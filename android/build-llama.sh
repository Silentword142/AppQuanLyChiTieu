#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

NDK_DIR="${ANDROID_NDK_HOME:-${ANDROID_NDK:-}}"
if [ -z "$NDK_DIR" ]; then
  for d in /opt/android-sdk/ndk/* /usr/local/lib/android/sdk/ndk/* "$HOME/android-sdk/ndk/"*; do
    if [ -d "$d" ]; then NDK_DIR="$d"; fi
  done
fi
[ -d "$NDK_DIR" ] || { echo "Không tìm thấy Android NDK (đặt ANDROID_NDK_HOME)"; exit 1; }

LLAMA_SRC="${LLAMA_SRC:-/home/antigravity/llama.cpp}"
if [ ! -d "$LLAMA_SRC" ]; then
  git clone --depth 1 https://github.com/ggml-org/llama.cpp.git "$LLAMA_SRC"
fi

BUILD_DIR="build-llama-arm64"
rm -rf "$BUILD_DIR"
cmake -S jni -B "$BUILD_DIR" \
  -DCMAKE_TOOLCHAIN_FILE="$NDK_DIR/build/cmake/android.toolchain.cmake" \
  -DANDROID_ABI=arm64-v8a \
  -DANDROID_PLATFORM=android-23 \
  -DCMAKE_BUILD_TYPE=Release \
  -DLLAMA_SRC="$LLAMA_SRC"

cmake --build "$BUILD_DIR" --target llama_jni -j"$(nproc)"

mkdir -p jniLibs/arm64-v8a
cp "$BUILD_DIR/libllama_jni.so" jniLibs/arm64-v8a/libllama_jni.so
STRIP="$NDK_DIR/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"
if [ -x "$STRIP" ]; then
  "$STRIP" --strip-unneeded jniLibs/arm64-v8a/libllama_jni.so
fi
ls -lh jniLibs/arm64-v8a/libllama_jni.so
