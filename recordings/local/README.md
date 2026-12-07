# Local HTTP fixture previews

Chromium runs the built Vue app and Sublimate library. A loopback HTTP gateway routes signing to two task handlers with distinct test credentials. Each handler calls the AWS SDK v3 presigner. Playwright intercepts the resulting PUTs inside Chromium, compares their exact URLs with the issuing task's output, checks the session token and byte checksum, and returns an ETag. The fixture keeps upload and object state in memory.

| Scenario | What the recording verifies |
| --- | --- |
| [Upload through both signers](./success.webm) | The fixture accepts parts 1–5 with Task A's URLs and part 6 with Task B's URL. The upload promise resolves. The fixture checks the completion manifest against the received ETags, then computes SHA-256 over the six received bodies in part order. |
| [Cancel in flight](./cancel.webm) | The browser cancels after part 1 succeeds while other PUTs are held in flight. The upload promise rejects, the backend issues an abort, and the fixture finds zero completed objects at that key and zero pending multipart uploads. |

The expected SHA-256 for the 36 MiB fixture is `1e2dd1864efa43fa8b6ed4263d9bd4c992c2d1891cfff5dce0e94c289707d69a`. The check shown at the end of each clip comes from the passing browser test. Recording adds the same 450 ms of response latency to each accepted PUT and pauses briefly before upload and after verification. Commercial AWS runs and their status are tracked in the [recordings index](../README.md).

## Reproduce

From the demo root, with Node 22 or newer, run

```sh
npm ci
npx playwright install chromium
npm run record:local
```

Each passing scenario replaces its WebM in this directory. To run the same assertions without recording, use `npm run test:browser`.
