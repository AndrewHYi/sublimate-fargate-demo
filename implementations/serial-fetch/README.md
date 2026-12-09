# Set up Serial Fetch

Serial Fetch is the plain JavaScript reference uploader bundled with the Sublimate demo. It splits a file into 6 MiB parts, requests one signed URL at a time, and waits for S3 to accept each part before sending the next. Each part gets one attempt.

## Run the demo locally

Use Git, Node.js 24 and npm on macOS or Linux. Clone the research project with its demo repositories, then start its local signing servers and MinIO storage.

```sh
git clone --recurse-submodules https://github.com/AndrewHYi/nr-fargate-lb-sign-research.git
cd nr-fargate-lb-sign-research
./proof/compatible/run.sh --interactive
```

Open the **After · Serial Fetch** link printed by the launcher and click **Upload test image**. Look for six accepted parts and a completed image. To check cleanup, select **Cancel after one part uploads** and click **Start cancellation demo**. Press Ctrl+C in the terminal when you finish. [Local demo instructions](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/blob/main/proof/compatible/README.md)

## Use the module in a browser app

The source lives in this repository. Copy [index.js](./index.js) and [fixture.js](../../fixture.js) together, keeping their relative paths. The module imports the part size from the fixture. The following example assumes your browser entry point lives at the repository root.

```js
import SerialFetch from './implementations/serial-fetch/index.js';

const uploader = new SerialFetch();

export function upload(file, endpoint) {
  uploader.setup({ endpoint });
  return uploader.add({ name: file.name, file });
}

export function cancelUpload() {
  return uploader.cancel();
}
```

Pass a nonempty browser `File` and the base URL of your authenticated signing API, such as `/api/uploads`. The demo obtains that URL from its session configuration and accepts its generated test image. Your app supplies its own endpoint and authorizes its own files. [HTTP contract and S3 CORS settings](../../docs/http-api.md)

The backend must implement `/start`, `/sign`, `/complete` and `/abort`. Serial Fetch expects each signed part to include `checksumSHA256` and reads the quoted `ETag` from the storage PUT. A successful `upload()` resolves with the server-assigned object key. Call `cancelUpload()` while the upload is active and handle the upload promise rejecting with `AbortError`.
