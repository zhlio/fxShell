#!/usr/bin/env bash
# Cross-build the unsigned NSIS test package from a Linux host.
set -euo pipefail
cd "$(dirname "$0")/.."

target=x86_64-pc-windows-gnu
gcc=x86_64-w64-mingw32-gcc
export WINDRES=x86_64-w64-mingw32-windres

# Use Rust's LLD directly. Older GNU ld releases generate incorrect base
# relocations for Rust's native Windows thread-local variables.
gcc_lib=$(dirname "$("$gcc" -print-libgcc-file-name)")
mingw_lib=$(dirname "$("$gcc" -print-file-name=libkernel32.a)")
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=rust-lld
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS="-Clinker-flavor=ld.lld -Clink-self-contained=yes -Lnative=$gcc_lib -Lnative=$mingw_lib"

metadata=$(cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 --locked --filter-platform "$target")
release="$(jq -er '.target_directory' <<<"$metadata")/$target/release"
loader_manifest=$(jq -er '.packages[] | select(.name == "webview2-com-sys") | .manifest_path' <<<"$metadata")
# tauri-build 2.6.3 searches the previous Cargo build-directory layout.
mkdir -p "$release/build/build"
cp "$(dirname "$loader_manifest")/x64/WebView2Loader.dll" "$release/WebView2Loader.dll"

bun run tauri build --ci --target "$target" --no-bundle -- --locked
scripts/check-windows-gnu.sh "$release/fxshell.exe"
bun run tauri bundle --ci --target "$target" --bundles nsis
