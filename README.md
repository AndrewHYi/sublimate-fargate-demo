# Sublimate on two Fargate tasks

**[Open the live Fargate session](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/blob/live-fargate/README.md)**, choose **After · Sublimate**, then **Upload test image**. The archived commercial session shows Amazon S3 accepting the sixth part from signer B and the complete object matching the original binary fixture. [Commercial AWS videos and receipts](./recordings/README.md)

A busy app can run on two servers. The browser splits a 36 MiB test image into six parts. In the Sublimate demo the first server (task A) signs upload links for parts 1–5. The second server (task B) signs the link for part 6. Each task uses its own AWS SDK v3 client and credentials. The browser sends the file bytes directly to S3 and returns the part ETags to the backend. [Sublimate browser library](https://github.com/AndrewHYi/sublimate) · [HTTP contract for backend implementers](./docs/http-api.md)

The app shows which task issued each URL, which parts received a successful PUT response, and how the upload promise settled. [Watch the local HTTP fixture previews](./recordings/local/README.md)

| Scenario | Expected result |
| --- | --- |
| `success` | S3 accepts URLs issued by both tasks. The downloaded object matches the fixture SHA-256. |
| `cancel` | The demo automatically cancels as soon as storage accepts a part. S3 has zero completed objects and zero pending multipart uploads at the run’s object key. |

The current test card is `vapor-test-card.bmp`, a 4,096 × 3,071 bitmap with six numbered color bands. Its full-object SHA-256 is `0efe12a4597c32a36b44e2492a93da121a4bf23c70ea9d8269341334d785636b`. Earlier recordings used a binary pattern with SHA-256 `1e2dd1864efa43fa8b6ed4263d9bd4c992c2d1891cfff5dce0e94c289707d69a`. [Commercial AWS recordings and results](./recordings/README.md) · [Stock Evaporate comparison](https://github.com/AndrewHYi/evaporate-fargate-demo)

## Inspect an upload

The **Source image** preview renders the browser File that will be uploaded. After a successful upload, **Open uploaded image in S3** opens the stored BMP in a new tab. The session-bound backend verifies the completed object before issuing a read link valid for up to 15 minutes. The S3 key ends in `fixture.bin`; the read response supplies the image type and original filename.

Select a tile under **File parts** to inspect the start of that part. The 32 × 8 image uses one grayscale pixel per byte from the first 256 bytes. The hex row shows the first 16 bytes and their starting offset. The preview and uploader read the same browser File.

Click **Upload test image** to start a fresh **Request log**. Elapsed times begin at the click. Follow the start response, both URL issuers, the status of each S3 PUT and the backend completion response. Clicking **Cancel** during an upload shows interrupted requests, the backend abort response and the rejected upload promise. A transient failure adds a retry event when the library schedules another request.

Filter the browser console for `[upload trace]` to see the same events with the demo, scenario and page-local run number. Inspect `window.proof.trace` for the current run. Each API response row with a `requestId` can be matched to the Fargate task’s `upload-api` event in CloudWatch Logs. Direct S3 PUT rows identify the signer, part, HTTP status and recognized S3 error code.

## Run the local tests

Use Node 24. The HTTP tests exercise the SDK presigner, retry recovery, cancellation races and object authorization. Chromium runs the built demo for Sublimate and every registered uploader against two task handlers with invented credentials. It checks a successful upload, cancellation during transfer and persistent storage denial. The production dependency audit fails on high or critical advisories. [Required checks for contributing an uploader](./CONTRIBUTING.md)

```sh
npm ci
npm run test:security
npm test
npx playwright install chromium
npm run test:browser
```

## Run in the proof stack

Build with `npm run build` and serve with `npm start`. Set `TASK_ID` to `A` or `B` and supply `S3_BUCKET`, `AWS_REGION` and `RUN_ID`. The default port is 3001. The health check is `GET /healthz`. Choose **A different server signs the last part** and click **Upload test image** to see the handoff. You can press **Cancel** while that upload is running. To see cancellation at any connection speed, choose **Cancel after one part uploads** and click **Start cancellation demo**. Storage discards the unfinished image. [Deployment and teardown](https://github.com/AndrewHYi/nr-fargate-lb-sign-research)


## Try another implementation

**After · Sublimate** (Demo 2) shows how an upload finishes when the load balancer switches signing tasks. Each task returns a complete presigned S3 URL with its own credentials and signature. Sublimate requests up to five URLs at once, uploads up to five parts in parallel with XHR, and retries transient failures.

**After · Serial Fetch** (Demo 3) uses the same signing API, fixture and integration tests with an independently written uploader. It requests one URL, uploads that part with native `fetch()` and waits for S3 before requesting the next. Each part gets one attempt. [Set up Serial Fetch](./implementations/serial-fetch/README.md)

**After · Ferrumist** (Demo 4) runs the Rust/WebAssembly uploader installed from its public repository at a pinned Git commit. Rust requests presigned URLs in pairs and uploads parts in order with browser fetch. Task B signs the last pair, so the trace shows parts 5 and 6 under B. Run `npm ci` to install the same dependency used in production demo builds. [Ferrumist repository](https://github.com/AndrewHYi/ferrumist) · [Package CI](https://github.com/AndrewHYi/ferrumist/actions/workflows/ci.yml) · [Pinned dependency](package.json)

**After · EvaporateJS Patched** (Demo 5) runs a fork of EvaporateJS 2.1.4, the library used in Demo 1. The stock cross-task demo combines task A’s credentials with task B’s signature for part 6, which S3 rejects. The fork requests one complete URL per part and sends the signed checksum and part bytes with XHR. Parts 1–5 use task A’s URLs and part 6 uses task B’s. Demos 2–4 implement the same signing protocol in separate uploaders. Select **After · EvaporateJS Patched** or open `/a/sublimate/?scenario=success&implementation=evaporate-patched`. [Patched EvaporateJS source](https://github.com/AndrewHYi/EvaporateJS/tree/19b4d6cc6465c78ac4d0101b38cf7adcd0460bac) · [Pinned dependency](package.json)

**After · Rehydrate** (Demo 6) installs the standalone TypeScript uploader from its MIT-licensed GitHub project at a full commit SHA. [Rehydrate source, protocol and CI](https://github.com/AndrewHYi/rehydrate)

Rehydrate can finish one multipart upload across two tabs. Select **Upload five parts and pause**. When the page shows **5 of 6 parts saved · 30 MiB**, close it and reopen the same demo in a new tab in the same browser profile. Choose **Resume last 6 MiB**. Task B signs part 6 and the browser completes the original object. The session expires 45 minutes after the upload starts. [Checkpoint and resume protocol](docs/http-api.md#rehydrate-checkpoints)

Install the independent package at a full GitHub commit. Run `node scripts/add-implementation.mjs team-uploader "Team uploader" @your-team/uploader` to register its export. The catalog records the dependency and the plain name `Team uploader`. Its navigation link reads **After · Team uploader**. The parent harness runs success and cancellation against the pinned catalog, verifies real storage responses and records results per implementation. [Contributor walkthrough](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/blob/main/docs/add-an-implementation.md)
