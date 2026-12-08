#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $(wasm-bindgen --version) == 'wasm-bindgen 0.2.130' ]] || { echo 'Use wasm-bindgen-cli 0.2.130' >&2; exit 1; }
# Make paths in Rust panic locations independent of the build machine.
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"$'\x1f'"--remap-path-prefix=$PWD=/ferrumist"
cargo build --target-dir target --release --locked --target wasm32-unknown-unknown
wasm-bindgen --target web --no-typescript --omit-default-module-path --remove-name-section \
  --out-dir target/bindgen target/wasm32-unknown-unknown/release/ferrumist.wasm
../../node_modules/.bin/esbuild src/adapter.js --bundle --format=esm --target=es2022 --platform=browser \
  --loader:.wasm=binary --minify --outfile=pkg/index.js
