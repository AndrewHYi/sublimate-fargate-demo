# Multipart upload HTTP contract

The uploader needs one backend configuration field, `endpoint`. It sends JSON POST requests to four paths below that endpoint. The backend owns object authorization, bucket selection, region, and AWS credentials. A Rails controller can provide the same interface using its S3 client and presigner.

In this demo, `POST /a/sublimate/api/success/config` or `POST /a/sublimate/api/cancel/config` with `{}` issues a 45-minute HttpOnly, SameSite=Strict session cookie. The response includes `endpoint`, a server-generated fixture `key`, and the UUID in that key for the proof runner. The library receives only `endpoint` during `setup`. Its own randomly generated `requestId` travels on every operation and identifies one accepted file across retries. A production controller should bind that ID and its generated key to the authenticated caller.

| Operation | JSON request | HTTP 200 JSON response |
| --- | --- | --- |
| `POST <endpoint>/start` | `{"requestId":"…","name":"vapor-test-card.bmp","size":37748736,"partSize":6291456}` | `{"uploadId":"…","key":"…"}` |
| `POST <endpoint>/sign` | `{"requestId":"…","uploadId":"…","key":"…","partNumbers":[1,2,3,4,5]}` | `{"urls":[{"partNumber":1,"url":"…","checksumSHA256":"…"},…]}` |
| `POST <endpoint>/complete` | `{"requestId":"…","uploadId":"…","key":"…","parts":[{"partNumber":1,"etag":"\"opaque-tag\""},…]}` | `{"key":"…"}` |
| `POST <endpoint>/abort` | `{"requestId":"…","uploadId":"…","key":"…"}` or `{"requestId":"…","name":"vapor-test-card.bmp"}` | `{}` |

### Start

Allocate a server-owned key and persist the upload ID, file size, part size and caller identity. A retry for the same request must reuse its original upload. Reject any attempt to change its identity or file parameters. This demo admits one fixture per session and derives its size and per-part checksums from the published fixture generator.

### Sign and upload parts

Authorize the exact key and upload ID before issuing a distinct URL for each requested part number. Accept one to five unique, one-based numbers within the file’s part count. The proof task that receives part six returns an HTTP 307 to the B route when needed. The browser follows the redirect and B answers with its own SDK-presigned URLs. Each successful API response includes `X-Proof-Task` for attribution.

The browser makes a binary PUT to each URL before it expires. Each descriptor can include `checksumSHA256`, the standard base64 encoding of the part’s 32-byte SHA-256 digest. When present, send that value verbatim in the `x-amz-checksum-sha256` request header. The proof backend supplies it for every part, and signs that header with the SDK’s `unhoistableHeaders` option. This allows S3 to validate the checksum when it receives the part. [S3 UploadPart](https://docs.aws.amazon.com/AmazonS3/latest/API/API_UploadPart.html)

Permit the application origin, PUT and the checksum request header in bucket CORS. Expose the ETag response header. Preserve the issued URL and the returned ETag, including quotation marks. The demo URLs last 120 seconds. On expiry, use the URL and checksum from the fresh descriptor together. Keep presigned URLs out of logs and evidence.

### Rehydrate checkpoints

Rehydrate includes `"implementation":"rehydrate"` in each API request. Its 45-minute HttpOnly cookie is scoped by demo and scenario. The cookie identifies a session record under `runs/<run>/state/sublimate/` in the bucket. S3 holds the part bytes under the multipart upload ID. The session record holds the key, operation ID, upload ID and ordered part receipts.

After each successful PUT, the browser posts the upload identity, `partNumber` and quoted `etag` to `/checkpoint`. Repeating an identical receipt succeeds. A skipped part or conflicting ETag returns 409. The server acknowledges after saving the receipt. Completion checks all six ETags against that record.

A fresh tab posts to `/resume` with the implementation field and its browser cookie. If storage interrupted a start or cancellation, the backend finishes that operation using its original ID. A fresh configuration stays blocked until recovery succeeds. The response is JSON `null` when no resumable upload exists. Otherwise it contains the original config, operation ID, upload ID, byte size, part size and receipts. The browser regenerates the fixed test card, requests fresh URLs starting at the first missing receipt, and submits the original manifest with the remaining receipts appended. A tab closed between a PUT and its checkpoint can send that part again at the same part number. The deterministic fixture makes the bytes identical.

### Complete

Accept the full ordered manifest and preserve the ETags exactly. The proof backend provides its expected SHA-256 for each part, completes the object, and records the result under the request ID. Return the same key if the same manifest is retried after completion. Persist the completion intent before calling S3 so an ambiguous response can be reconciled with the unique object key, request metadata and expected size. Reject a different manifest for a previously submitted completion.

A successful `add()` resolves to the key. Its `complete(xhr, objectKey, stats)` callback receives the XHR from this backend POST. Code that examines `xhr.responseText` receives the JSON completion response.

### View the completed test image

The demo UI posts `{"key":"…"}` to `<endpoint>/image` after the uploader resolves with its assigned key. Task A requires the original session cookie, matching scenario and key, and a completed session. It checks the stored object's byte count, MIME type and upload request metadata using `HeadObject`. The original browser filename is `vapor-test-card.bmp`. The server owns the S3 key, which ends in `fixture.bin`.

The response is `{"url":"…"}`. Opening that URL sends a signed GET directly to storage. The GET specifies `image/bmp`, inline disposition with the source filename, and `Cache-Control: no-store`. Its lifetime is capped at 15 minutes and the remaining session lifetime. The browser keeps the URL in the link and omits it from proof output. A link lookup failure leaves the upload complete and can be retried.

### Abort and retry

Abort all outstanding multipart uploads belonging to the request and acknowledge once cleanup finishes. If the client lost the start response, it sends the request ID and name so the server can locate and abort the upload. If that abort arrives before start, write an aborted record immediately. A late start must observe it. A repeated abort succeeds after cleanup. An upload already committed by S3 returns a conflict.

The proof routes lifecycle mutations to the single A task and serializes concurrent mutations for each session. Both A and B read run-scoped S3 state records. Conditional writes detect stale state. A retry of an interrupted start looks up pending multipart uploads at the session’s exact key. Completion retries consult the saved manifest and S3 object metadata. For a deployment with several lifecycle writers, serialize transitions by request ID using the application’s durable store.

### Errors

Respond with a non-2xx status and an error object such as `{"error":"Upload does not belong to this session"}`. Use 400 for invalid data, 403 for unauthorized requests and 409 for conflicting state. The uploader retries transient transport errors, 408, 429 and 5xx with bounded backoff. A recognized S3 expiry response causes it to request a fresh URL. Other terminal failures trigger backend abort. S3 returns its own response format on the separate PUT requests.
