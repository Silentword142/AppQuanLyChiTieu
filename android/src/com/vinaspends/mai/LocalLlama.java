package com.vinaspends.mai;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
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
 * Chạy model .gguf (ví dụ spendy-qwen-0.5b.gguf hoặc Qwen2.5-1.5B) 100% offline trên điện thoại qua llama.cpp (JNI).
 * Hỗ trợ:
 *  - Nhập trực tiếp file .gguf từ bộ nhớ điện thoại (importModelFromUri)
 *  - Tải ngoài từ URL vào bộ nhớ trong của app (getFilesDir()/models/)
 * Tự động giải phóng RAM sau 2 phút không dùng.
 */
public class LocalLlama {
    public static final String DEFAULT_MODEL_NAME = "qwen2.5-1.5b-instruct-q4_k_m.gguf";
    public static final String DEFAULT_MODEL_URL =
            "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf";

    private static final String PREFS = "spendy_local_llama";
    private static final String KEY_MODEL_NAME = "active_model_name";
    private static final long MIN_MODEL_BYTES = 50_000_000L;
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
    private final SharedPreferences prefs;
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
        this.prefs = this.appCtx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public boolean isSupported() {
        return nativeAvailable;
    }

    private File modelsDir() {
        File dir = new File(appCtx.getFilesDir(), "models");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    public String activeModelName() {
        String name = prefs.getString(KEY_MODEL_NAME, DEFAULT_MODEL_NAME);
        if (name == null || name.trim().isEmpty()) return DEFAULT_MODEL_NAME;
        return name;
    }

    private void setActiveModelName(String name) {
        prefs.edit().putString(KEY_MODEL_NAME, name).apply();
    }

    public File modelFile() {
        return new File(modelsDir(), activeModelName());
    }

    public boolean isDownloaded() {
        File f = modelFile();
        return f.exists() && f.length() >= MIN_MODEL_BYTES;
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
            o.put("downloadedBytes", dl && !downloading ? f.length() : downloadedBytes);
            o.put("totalBytes", dl && !downloading ? f.length() : totalBytes);
            int pct = 0;
            if (dl && !downloading) pct = 100;
            else if (totalBytes > 0) pct = (int) Math.min(99, (downloadedBytes * 100L) / totalBytes);
            o.put("progress", pct);
            o.put("modelName", activeModelName());
            o.put("modelPath", f.getAbsolutePath());
            o.put("error", lastError == null ? JSONObject.NULL : lastError);
            return o.toString();
        } catch (Exception e) {
            return "{\"supported\":" + nativeAvailable + ",\"downloaded\":false}";
        }
    }

    private static String sanitizeName(String raw) {
        String n = raw == null ? "" : raw.trim();
        n = n.replaceAll("[^a-zA-Z0-9._-]", "_");
        if (n.isEmpty()) n = "spendy-custom.gguf";
        if (!n.toLowerCase().endsWith(".gguf")) n = n + ".gguf";
        return n;
    }

    public void importModelFromUri(final Uri uri, final String displayName, final long expectedSize) {
        if (uri == null || downloading) return;
        dlCancel.set(false);
        downloading = true;
        lastError = null;
        downloadedBytes = 0;
        totalBytes = expectedSize > 0 ? expectedSize : 0;

        final String safeName = sanitizeName(displayName);

        dlExec.execute(new Runnable() {
            @Override
            public void run() {
                File dir = modelsDir();
                File target = new File(dir, safeName);
                File part = new File(dir, safeName + ".part");
                InputStream in = null;
                FileOutputStream out = null;
                try {
                    in = appCtx.getContentResolver().openInputStream(uri);
                    if (in == null) throw new Exception("Không mở được file đã chọn");
                    out = new FileOutputStream(part, false);
                    byte[] buf = new byte[131072];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        if (dlCancel.get()) throw new Exception("Đã huỷ chép model");
                        out.write(buf, 0, n);
                        downloadedBytes += n;
                    }
                    out.flush();
                    out.close();
                    out = null;
                    in.close();
                    in = null;

                    if (part.length() < MIN_MODEL_BYTES) {
                        part.delete();
                        throw new Exception("File không phải model GGUF hợp lệ (quá nhỏ)");
                    }

                    // Giải phóng model cũ & dọn file cũ khác tên để tiết kiệm bộ nhớ
                    unload();
                    File old = modelFile();
                    if (old.exists() && !old.getName().equals(safeName)) old.delete();
                    if (target.exists()) target.delete();
                    if (!part.renameTo(target)) {
                        throw new Exception("Không lưu được file model vào bộ nhớ app");
                    }
                    setActiveModelName(safeName);
                } catch (Exception e) {
                    lastError = e.getMessage();
                    if (part.exists()) part.delete();
                } finally {
                    try { if (out != null) out.close(); } catch (Exception ignored) {}
                    try { if (in != null) in.close(); } catch (Exception ignored) {}
                    downloading = false;
                }
            }
        });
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
                File dir = modelsDir();
                File target = new File(dir, DEFAULT_MODEL_NAME);
                File part = new File(dir, DEFAULT_MODEL_NAME + ".part");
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
                    if (part.length() < MIN_MODEL_BYTES) {
                        throw new Exception("File tải về không hợp lệ");
                    }
                    unload();
                    File old = modelFile();
                    if (old.exists() && !old.getName().equals(DEFAULT_MODEL_NAME)) old.delete();
                    if (target.exists()) target.delete();
                    if (!part.renameTo(target)) {
                        throw new Exception("Không lưu được file model");
                    }
                    setActiveModelName(DEFAULT_MODEL_NAME);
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
                File dir = modelsDir();
                File[] files = dir.listFiles();
                if (files != null) {
                    for (File f : files) f.delete();
                }
                setActiveModelName(DEFAULT_MODEL_NAME);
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
            if (cb != null) cb.onDone(requestId, null, "Chưa nạp file model .gguf");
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
