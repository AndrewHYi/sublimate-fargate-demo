# Sublimate on two Fargate tasks

**[Open the live Fargate session](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/blob/live-fargate/README.md)**, choose **After · Sublimate** and click **Upload fixture**. Amazon S3 accepted the sixth part from signer B. All six parts completed and the downloaded file matched the fixture SHA-256. [Commercial AWS videos and receipts](./recordings/README.md)

This Vue app uploads a deterministic 36 MiB file in six parts. Task A starts the multipart upload and issues URLs for parts 1–5. Task B issues the URL for part 6. Each task uses its own AWS SDK v3 client and credentials. The browser sends the file bytes directly to S3 and returns the part ETags to the backend. [Sublimate browser library](https://github.com/AndrewHYi/sublimate) · [HTTP contract for backend implementers](./docs/http-api.md)

The app shows which task issued each URL, which parts received a successful PUT response, and how the upload promise settled. [Watch the local HTTP fixture previews](./recordings/local/README.md)

| Scenario | Expected result |
| --- | --- |
| `success` | S3 accepts URLs issued by both tasks. The downloaded object matches the fixture SHA-256. |
| `cancel` | Cancelling while a part is in flight rejects the browser’s upload promise. S3 has zero completed objects and zero pending multipart uploads at the run’s object key. |

The commercial proof uses the same fixture as the stock Evaporate comparison. Each byte at offset `i` equals `i % 251`. The full-object SHA-256 is `1e2dd1864efa43fa8b6ed4263d9bd4c992c2d1891cfff5dce0e94c289707d69a`. [Commercial AWS recordings and results](./recordings/README.md) · [Stock Evaporate comparison](https://github.com/AndrewHYi/evaporate-fargate-demo)

## Inspect an upload

Select a tile under **Fixture bytes** to inspect the start of that part. The 32 × 8 image uses one grayscale pixel per byte from the first 256 bytes. The hex row shows the first 16 bytes and their starting offset. The preview and uploader read the same browser File.

Click **Upload fixture** to start a fresh **Developer trace**. Elapsed times begin at the click. Follow the start response, both URL issuers, the status of each S3 PUT and the backend completion response. Clicking **Cancel** during an upload shows interrupted requests, the backend abort response and the rejected upload promise. A transient failure adds a retry event when the library schedules another request.

Filter the browser console for `[upload trace]` to see the same events with the demo, scenario and page-local run number. Inspect `window.proof.trace` for the current run. Each API response row with a `requestId` can be matched to the Fargate task’s `upload-api` event in CloudWatch Logs. Direct S3 PUT rows identify the signer, part, HTTP status and recognized S3 error code.

## Run the local tests

Use Node 22 or newer. The HTTP tests exercise the AWS SDK presigner, retry recovery, cancellation races and object authorization. The Chromium tests run the built app with both task handlers and a local S3 fixture. They verify the uploaded bytes and cancel after the first part succeeds. The tests use invented task credentials.

```sh
npm ci
npm test
npx playwright install chromium
npm run test:browser
```

## Run in the proof stack

Build with `npm run build` and serve with `npm start`. Set `TASK_ID` to `A` or `B` and supply `S3_BUCKET`, `AWS_REGION` and `RUN_ID`. The default port is 3001. The health check is `GET /healthz`. Open `/a/sublimate/?scenario=success` or `/a/sublimate/?scenario=cancel` and click **Upload fixture**. The cancel button becomes available once the library accepts the file. The proof runner holds outstanding parts during its cancellation check. [Deployment and teardown](https://github.com/AndrewHYi/nr-fargate-lb-sign-research)


## Try another implementation

**Demo 2 (Sublimate)** shows how the browser can finish the upload when the load balancer switches signing tasks. Each task returns a complete presigned S3 URL with its own credentials and signature. Sublimate requests up to five URLs at once, uploads up to five parts in parallel with XHR, and retries transient failures.

**Demo 3 (Serial Fetch)** keeps that signing API and swaps the browser uploader. It requests one URL, uploads that part with native `fetch()`, then waits for S3 before requesting the next. Each part gets one attempt. Select **Serial Fetch** in the navigation to see an independently written uploader run against the same fixture, Fargate tasks, and integration tests.

**Demo 4 (Ferrumist)** installs the Rust/WebAssembly uploader from its own public repository using npm and a full Git commit. Rust requests presigned URLs in pairs and uploads parts in order with browser fetch. Task B signs the last pair, so the trace shows parts 5 and 6 under B. Run `npm ci` to install the same dependency used in production demo builds. [Ferrumist repository](https://github.com/AndrewHYi/ferrumist) · [Package CI](https://github.com/AndrewHYi/ferrumist/actions/workflows/ci.yml) · [Pinned dependency](package.json)

Run `node scripts/add-implementation.mjs team-uploader "Team uploader"` to scaffold an editable candidate and register it. The parent harness runs success and cancellation against the pinned catalog, verifies real storage responses and records results per implementation. [Contributor walkthrough](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/blob/main/docs/add-an-implementation.md)
