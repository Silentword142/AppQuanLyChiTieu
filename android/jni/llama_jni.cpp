#include <android/log.h>
#include <jni.h>
#include <unistd.h>
#include <algorithm>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#include "llama.h"
#include "common.h"
#include "sampling.h"

#define TAG "SpendyLlama"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO,  TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN,  TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

namespace {
std::mutex g_mutex;
llama_model *g_model = nullptr;
llama_context *g_ctx = nullptr;
bool g_backend_init = false;

constexpr int CTX_SIZE = 2048;
constexpr int BATCH_SIZE = 256;

void llama_log_cb(ggml_log_level level, const char *text, void *) {
    if (!text) return;
    if (level >= GGML_LOG_LEVEL_ERROR) {
        LOGE("%s", text);
    } else if (level == GGML_LOG_LEVEL_WARN) {
        LOGW("%s", text);
    }
}

void free_model_locked() {
    if (g_ctx) {
        llama_free(g_ctx);
        g_ctx = nullptr;
    }
    if (g_model) {
        llama_model_free(g_model);
        g_model = nullptr;
    }
}
} // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_vinaspends_mai_LocalLlama_nativeLoadModel(JNIEnv *env, jclass, jstring jpath) {
    std::lock_guard<std::mutex> lock(g_mutex);
    if (!g_backend_init) {
        llama_log_set(llama_log_cb, nullptr);
        llama_backend_init();
        g_backend_init = true;
    }
    free_model_locked();

    const char *path = env->GetStringUTFChars(jpath, nullptr);
    if (!path) return -1;

    llama_model_params mparams = llama_model_default_params();
    mparams.n_gpu_layers = 0;
    llama_model *model = llama_model_load_from_file(path, mparams);
    env->ReleaseStringUTFChars(jpath, path);

    if (!model) {
        LOGE("Failed to load GGUF model");
        return -2;
    }

    int n_threads = (int) sysconf(_SC_NPROCESSORS_ONLN);
    n_threads = std::max(2, std::min(4, n_threads - 2));

    llama_context_params cparams = llama_context_default_params();
    cparams.n_ctx = CTX_SIZE;
    cparams.n_batch = BATCH_SIZE;
    cparams.n_ubatch = BATCH_SIZE;
    cparams.n_threads = n_threads;
    cparams.n_threads_batch = n_threads;

    llama_context *ctx = llama_init_from_model(model, cparams);
    if (!ctx) {
        LOGE("Failed to create llama_context");
        llama_model_free(model);
        return -3;
    }

    g_model = model;
    g_ctx = ctx;
    LOGI("Loaded model successfully (threads=%d, ctx=%d)", n_threads, CTX_SIZE);
    return 0;
}

extern "C" JNIEXPORT void JNICALL
Java_com_vinaspends_mai_LocalLlama_nativeUnloadModel(JNIEnv *, jclass) {
    std::lock_guard<std::mutex> lock(g_mutex);
    free_model_locked();
    LOGI("Unloaded model");
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_vinaspends_mai_LocalLlama_nativeIsLoaded(JNIEnv *, jclass) {
    std::lock_guard<std::mutex> lock(g_mutex);
    return (g_model != nullptr && g_ctx != nullptr) ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_vinaspends_mai_LocalLlama_nativeComplete(
        JNIEnv *env,
        jclass,
        jstring jsystem,
        jstring juser,
        jint max_tokens) {
    std::lock_guard<std::mutex> lock(g_mutex);
    if (!g_model || !g_ctx) {
        return env->NewStringUTF("{\"error\":\"MODEL_NOT_LOADED\"}");
    }

    const char *sys_c = jsystem ? env->GetStringUTFChars(jsystem, nullptr) : "";
    const char *usr_c = juser ? env->GetStringUTFChars(juser, nullptr) : "";
    std::string sys_str(sys_c ? sys_c : "");
    std::string usr_str(usr_c ? usr_c : "");
    if (jsystem && sys_c) env->ReleaseStringUTFChars(jsystem, sys_c);
    if (juser && usr_c) env->ReleaseStringUTFChars(juser, usr_c);

    // Format using Qwen2.5 ChatML template
    std::string prompt;
    if (!sys_str.empty()) {
        prompt += "<|im_start|>system\n" + sys_str + "<|im_end|>\n";
    }
    prompt += "<|im_start|>user\n" + usr_str + "<|im_end|>\n<|im_start|>assistant\n";

    // Clear KV cache before each independent request
    llama_memory_clear(llama_get_memory(g_ctx), false);

    const llama_vocab *vocab = llama_model_get_vocab(g_model);
    std::vector<llama_token> tokens = common_tokenize(g_ctx, prompt, true, true);

    int max_prompt = CTX_SIZE - 64;
    if ((int) tokens.size() > max_prompt) {
        LOGW("Prompt truncated from %zu to %d tokens", tokens.size(), max_prompt);
        tokens.resize(max_prompt);
    }

    common_batch batch(g_ctx);
    for (int i = 0; i < (int) tokens.size(); i += BATCH_SIZE) {
        int cur = std::min((int) tokens.size() - i, BATCH_SIZE);
        batch.clear();
        for (int j = 0; j < cur; j++) {
            bool want_logit = (i + j == (int) tokens.size() - 1);
            batch.add(tokens[i + j], i + j, 0, want_logit);
        }
        if (llama_process(g_ctx, LLAMA_PROCESS_TYPE_DECODE, batch.get()) != 0) {
            LOGE("llama_process failed during prompt eval");
            return env->NewStringUTF("{\"error\":\"DECODE_FAILED\"}");
        }
    }

    common_params_sampling sparams;
    sparams.temp = 0.1f;
    sparams.top_p = 0.9f;
    common_sampler *sampler = common_sampler_init(g_model, sparams);

    int pos = (int) tokens.size();
    int limit = std::min((int) max_tokens, CTX_SIZE - pos - 4);
    std::string output;

    for (int step = 0; step < limit; step++) {
        llama_token tok = common_sampler_sample(sampler, g_ctx, -1);
        common_sampler_accept(sampler, tok, true);

        if (llama_vocab_is_eog(vocab, tok)) {
            break;
        }

        std::string piece = common_token_to_piece(g_ctx, tok);
        output += piece;
        if (output.find("<|im_end|>") != std::string::npos) {
            size_t p = output.find("<|im_end|>");
            output.resize(p);
            break;
        }

        batch.clear();
        batch.add(tok, pos, 0, true);
        if (llama_process(g_ctx, LLAMA_PROCESS_TYPE_DECODE, batch.get()) != 0) {
            LOGE("llama_process failed during generation");
            break;
        }
        pos++;
    }

    common_sampler_free(sampler);
    return env->NewStringUTF(output.c_str());
}
