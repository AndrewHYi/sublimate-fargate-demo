# Ferrumist

Ferrumist combines *ferrum* (iron) and *mist*. This MIT-licensed browser uploader is Demo 4 in the Fargate multipart signing comparison. Rust compiled to WebAssembly requests part URLs in pairs and sends the parts in order. The browser’s Fetch API sends file slices directly to S3. A small JavaScript adapter loads the module, creates the request ID and exposes cancellation.

On the six-part fixture, task A signs parts 1–4 and task B signs parts 5–6. Each URL carries its issuing task’s credentials and signature. The backend owns signing and authorization. Rust checks the requested part numbers, passes the signed checksum header on each PUT, collects the ETags, and returns the confirmed object key. [Demo signing API](../../docs/http-api.md)

## Use the package

The demo installs `@sublimate-demo/ferrumist` 0.1.0 from this directory. Its checked-in browser ES module embeds the compiled Wasm. Selecting another uploader leaves Ferrumist unloaded. For a separate checkout, run `npm pack` in this directory and install the resulting tarball in your browser project.

```js
import Ferrumist from '@sublimate-demo/ferrumist';

const uploader = new Ferrumist();
await uploader.setup({ endpoint }); // Upload API from the backend's configuration response
const result = uploader.add({ name: file.name, file, progress: fraction => console.log(fraction) });
cancelButton.onclick = () => uploader.cancel();
const key = await result;
```

One instance accepts one active nonempty browser File at a time. Parts are 6 MiB, up to 10,000 per file. Progress advances after each accepted PUT. Each request gets one attempt. Upload failure or cancellation triggers backend cleanup. The add promise rejects after abort, and a failed cleanup also rejects cancel(). If completion has already been sent, cancellation waits for its result. The fixture tests cover a signer handoff and cancellation within one browser session.

## Build and test

From the demo repository root, run the following commands. Cargo uses the toolchain and Wasm target in `rust-toolchain.toml`. The binding generator must match the locked Rust crate.

```sh
npm ci
cd packages/ferrumist
rustup component add rustfmt clippy
cargo install --locked wasm-bindgen-cli --version 0.2.130
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
./build.sh
git diff --exit-code -- pkg/index.js
cd ../..
npm test
npm run test:browser
```

Contributors edit `src/lib.rs`, `src/http.rs` and `src/adapter.js`. Commit the rebuilt `pkg/index.js` and Cargo.lock with source or dependency changes. Update THIRD-PARTY-NOTICES.txt when locked licenses change. CI checks the packed consumer import and recompiles the distributed module. Chromium tests verify Wasm instantiation, the actual signer batches, S3 responses, and abort behavior. [Contributing](../../CONTRIBUTING.md) · [Security reporting](../../SECURITY.md) · [Rust fetch bindings](https://wasm-bindgen.github.io/wasm-bindgen/examples/fetch.html)
