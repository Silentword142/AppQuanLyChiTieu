package com.vinaspends.mai;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Chạy Qwen2.5-1.5B-Instruct (.gguf) 100% offline trên điện thoại qua llama.cpp (JNI).
 * File model được tải ngoài vào bộ nhớ trong của app (getFilesDir()/models/) để APK nhẹ.
 * Tự động giải phóng RAM sau 2 phút không dùng.
 */
public class LocalLlama {
    public static final String DEFAULT_MODEL_NAME = "qwen2.5-1.5b-instruct-q4_k_m.gguf";
    public static final String DEFAULT_MODEL_URL =
            "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf";

    private static final long IDLE_UNLOAD_MS = 120_000L;

    private static final boolean nativeAvailable;
    static {
        boolean ok = false;
        try {
            System.loadLibrary("llama_jni");
            ok = true;
        } catch (Throwable t) {
            ok = false;
        }
        nativeAvailable = ok;
    }

    private static native int nativeLoadModel(String path);
    private static native void nativeUnloadModel();
    private static native boolean nativeIsLoaded();
    private static native String nativeComplete(String systemPrompt, String userPrompt, int maxTokens);

    public interface ResultCallback {
        void onDone(String requestId, String text, String error);
    }

    private final Context appCtx;
    private final ExecutorService inferExec = Executors.newSingleThreadExecutor();
    private final ExecutorService dlExec = Executors.newSingleThreadExecutor();
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean dlCancel = new AtomicBoolean(false);

    private volatile boolean busy = false;
    private volatile boolean downloading = false;
    private volatile long downloadedBytes = 0;
    private volatile long totalBytes = 0;
    private volatile String lastError = null;

    private final Runnable idleUnloadTask = new Runnable() {
        @Override
        public void run() {
            if (!busy && nativeAvailable && nativeIsLoaded()) {
                inferExec.execute(new Runnable() {
                    @Override
                    public void run() {
                        if (!busy) nativeUnloadModel();
                    }
                });
            }
        }
    };

    public LocalLlama(Context ctx) {
        this.appCtx = ctx.getApplicationContext();
    }

    public boolean isSupported() {
        return nativeAvailable;
    }

    public File modelFile() {
        File dir = new File(appCtx.getFilesDir(), "models");
        if (!dir.exists()) dir.mkdirs();
        return new File(dir, DEFAULT_MODEL_NAME);
    }

    public boolean isDownloaded() {
        File f = modelFile();
        return f.exists() && f.length() > 100_000_000L;
    }

    public String statusJson() {
        try {
            File f = modelFile();
            boolean dl = isDownloaded();
            JSONObject o = new JSONObject();
            o.put("supported", nativeAvailable);
            o.put("loaded", nativeAvailable && nativeIsLoaded());
            o.put("busy", busy);
            o.put("downloaded", dl);
            o.put("downloading", downloading);
            o.put("downloadedBytes", dl ? f.length() : downloadedBytes);
            o.put("totalBytes", dl ? f.length() : totalBytes);
            int pct = 0;
            if (dl) pct = 100;
            else if (totalBytes > 0) pct = (int) Math.min(99, (downloadedBytes * 100L) / totalBytes);
            o.put("progress", pct);
            o.put("modelName", DEFAULT_MODEL_NAME);
            o.put("modelPath", f.getAbsolutePath());
            o.put("error", lastError == null ? JSONObject.NULL : lastError);
            return o.toString();
        } catch (Exception e) {
            return "{\"supported\":" + nativeAvailable + ",\"downloaded\":false}";
        }
    }

    public void downloadModel(final String customUrl) {
        if (downloading) return;
        dlCancel.set(false);
        downloading = true;
        lastError = null;
        downloadedBytes = 0;
        totalBytes = 0;

        final String urlStr = (customUrl != null && !customUrl.trim().isEmpty())
                ? customUrl.trim() : DEFAULT_MODEL_URL;

        dlExec.execute(new Runnable() {
            @Override
            public void run() {
                File target = modelFile();
                File part = new File(target.getParentFile(), DEFAULT_MODEL_NAME + ".part");
                HttpURLConnection conn = null;
                InputStream in = null;
                FileOutputStream out = null;
                try {
                    long existing = part.exists() ? part.length() : 0L;
                    String currentUrl = urlStr;
                    int redirects = 0;
                    while (true) {
                        conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                        conn.setInstanceFollowRedirects(false);
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(30000);
                        conn.setRequestProperty("User-Agent", "SpendyApp/1.0");
                        if (existing > 0) {
                            conn.setRequestProperty("Range", "bytes=" + existing + "-");
                        }
                        int code = conn.getResponseCode();
                        if (code == HttpURLConnection.HTTP_MOVED_PERM || code == HttpURLConnection.HTTP_MOVED_TEMP
                                || code == 307 || code == 308) {
                            String loc = conn.getHeaderField("Location");
                            conn.disconnect();
                            if (loc == null || ++redirects > 8) throw new Exception("Quá nhiều chuyển hướng");
                            currentUrl = new URL(new URL(currentUrl), loc).toString();
                            continue;
                        }
                        if (code == 416) {
                            part.delete();
                            existing = 0;
                            conn.disconnect();
                            continue;
                        }
                        if (code != 200 && code != 206) {
                            throw new Exception("HTTP " + code);
                        }
                        boolean append = (code == 206 && existing > 0);
                        if (!append) existing = 0;
                        long contentLen = conn.getContentLengthLong();
                        totalBytes = contentLen > 0 ? existing + contentLen : 0;
                        downloadedBytes = existing;

                        in = conn.getInputStream();
                        out = new FileOutputStream(part, append);
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            if (dlCancel.get()) throw new Exception("Đã huỷ tải");
                            out.write(buf, 0, n);
                            downloadedBytes += n;
                        }
                        out.flush();
                        out.close();
                        out = null;
                        in.close();
                        in = null;
                        conn.disconnect();
                        conn = null;
                        break;
                    }
                    if (part.length() < 100_000_000L) {
                        throw new Exception("File tải về không hợp lệ");
                    }
                    if (target.exists()) target.delete();
                    if (!part.renameTo(target)) {
                        throw new Exception("Không lưu được file model");
                    }
                } catch (Exception e) {
                    lastError = e.getMessage();
                } finally {
                    try { if (out != null) out.close(); } catch (Exception ignored) {}
                    try { if (in != null) in.close(); } catch (Exception ignored) {}
                    try { if (conn != null) conn.disconnect(); } catch (Exception ignored) {}
                    downloading = false;
                }
            }
        });
    }

    public void cancelDownload() {
        dlCancel.set(true);
    }

    public void unload() {
        uiHandler.removeCallbacks(idleUnloadTask);
        if (!nativeAvailable) return;
        inferExec.execute(new Runnable() {
            @Override
            public void run() {
                nativeUnloadModel();
            }
        });
    }

    public void deleteModel() {
        cancelDownload();
        uiHandler.removeCallbacks(idleUnloadTask);
        inferExec.execute(new Runnable() {
            @Override
            public void run() {
                if (nativeAvailable) nativeUnloadModel();
                File f = modelFile();
                if (f.exists()) f.delete();
                File p = new File(f.getParentFile(), DEFAULT_MODEL_NAME + ".part");
                if (p.exists()) p.delete();
                downloadedBytes = 0;
                totalBytes = 0;
                lastError = null;
            }
        });
    }

    public void completeAsync(final String requestId, final String systemPrompt, final String userPrompt,
                              final int maxTokens, final ResultCallback cb) {
        if (!nativeAvailable) {
            if (cb != null) cb.onDone(requestId, null, "Thiết bị không hỗ trợ thư viện llama.cpp");
            return;
        }
        if (!isDownloaded()) {
            if (cb != null) cb.onDone(requestId, null, "Chưa tải model Qwen2.5-1.5B");
            return;
        }
        uiHandler.removeCallbacks(idleUnloadTask);
        inferExec.execute(new Runnable() {
            @Override
            public void run() {
                busy = true;
                String out = null;
                String err = null;
                try {
                    if (!nativeIsLoaded()) {
                        int rc = nativeLoadModel(modelFile().getAbsolutePath());
                        if (rc != 0) err = "Không nạp được model (mã " + rc + ")";
                    }
                    if (err == null) {
                        out = nativeComplete(systemPrompt == null ? "" : systemPrompt,
                                userPrompt == null ? "" : userPrompt,
                                maxTokens > 0 ? maxTokens : 512);
                    }
                } catch (Throwable t) {
                    err = t.getMessage();
                } finally {
                    busy = false;
                    uiHandler.postDelayed(idleUnloadTask, IDLE_UNLOAD_MS);
                }
                if (cb != null) cb.onDone(requestId, out, err);
            }
        });
    }
}
