# Sublimate

Sublimate uploads browser `File` objects directly to S3. Your upload API authorizes the key and uses its own AWS credentials to create a multipart upload, sign parts and complete it. Each signing task can use its own temporary credentials because the browser sends the complete URL issued for each part. The package ships ES modules, TypeScript declarations and zero runtime dependencies.

## Install

From your browser app's project directory, install the revision used by the Fargate demo. Use Git, Node.js 24 and npm. The Git install builds the ES module and TypeScript declarations. Commit the resulting lockfile so the rest of your team can run `npm ci`.

```sh
npm install 'git+https://github.com/AndrewHYi/sublimate.git#e6782b503b842f99d9c0de0804e744e744e050f7'
```

## Upload a file

Point `endpoint` at your own [multipart upload API](#upload-api). The example uses `/api/uploads`, so its signing route is `POST /api/uploads/sign`. Pass a browser `File`, for example the file selected in a file input, to `upload(file)`.

```ts
import { Sublimate } from 'sublimate';

const uploader = new Sublimate();
uploader.setup({ endpoint: '/api/uploads' });

export async function upload(file: File) {
  return uploader.add({
    name: file.name,
    file,
    progress(fraction, stats) {
      console.log(Math.round(100 * fraction), stats.readableSpeed);
    },
    complete(xhr, objectKey, stats) {
      console.log(xhr.responseText, objectKey, stats.totalUploaded);
    },
    warn(message) { console.warn(message); },
    error(message) { console.error(message); },
  });
}

export function cancelUploads() {
  return uploader.cancel();
}
```

`setup({ endpoint })` accepts a base path or URL. Obtain it from your backend's runtime configuration. Each accepted upload retains its configured endpoint until it settles.

`add(options)` returns a promise for the completed object key. Handle rejection for failed and cancelled uploads. The server may return a key that differs from the requested name. `count()` returns the cumulative number accepted by this instance, including failed, cancelled and completed uploads.

`cancel()` cancels files queued or transferring when called. It waits for backend cleanup. Each such upload rejects with an `AbortError` after cleanup. When the browser has already dispatched completion, cancellation waits for that result because the server may already have committed the object. If backend abort cannot be confirmed, the affected upload rejects with an `AggregateError` containing the original and cleanup errors, and `cancel()` rejects. Uploads added after the call can proceed. Reloading the page starts a new session.

## Callbacks

| Callback | Arguments and timing |
| --- | --- |
| `progress(fraction, stats)` | Called at the start, as new bytes transfer, and on completion. The fraction ranges from 0 to 1. A zero-byte file reaches 1 when the backend completes it. |
| `complete(xhr, objectKey, stats)` | Called once on success. The XHR is the successful **backend complete POST**. Its `responseText` contains backend JSON, typically `{"key":"…"}`. Code expecting an S3 XML response needs to read the backend response instead. |
| `warn(message)` | Describes a transient request failure that will be retried. |
| `error(message)` | Reports the reason an accepted upload failed or was cancelled. |

These signatures follow the documented Evaporate callbacks. Compatibility with the consuming private application remains unverified. [Evaporate callback reference](https://github.com/TTLabs/EvaporateJS/wiki/Evaporate.prototype.add%28%29)

| Progress field | Meaning |
| --- | --- |
| `fileSize` | Total bytes in the file |
| `loaded` | New logical bytes since the preceding progress callback |
| `totalUploaded` | Sum of the furthest byte positions reached in individual parts. Retransmitted bytes count once. |
| `remainingSize` | File size minus total uploaded bytes |
| `speed` | Average logical bytes per second since this upload started |
| `readableSpeed` | Formatted transfer rate, empty before any bytes transfer |
| `secondsLeft` | Estimated remaining seconds, or −1 while the transfer rate is unknown |

## Upload API

The browser sends JSON by POST to the following paths below `endpoint`. Each upload receives a random UUID `requestId`. The backend must authenticate each call, authorize the requested name and enforce its own limits. Bind the upload ID and authorized key to the caller and request ID. Keep this state available to all tasks serving the endpoint. The demo includes a [Node implementation](https://github.com/AndrewHYi/sublimate-fargate-demo/tree/main/server).

| Path | JSON request | Successful response |
| --- | --- | --- |
| `/start` | `{requestId, name, size, partSize}` | `{uploadId, key}` |
| `/sign` | `{requestId, uploadId, key, partNumbers: [1, 2]}` | `{urls: [{partNumber: 1, url}, {partNumber: 2, url}]}` |
| `/complete` | `{requestId, uploadId, key, parts: [{partNumber: 1, etag}, …]}` | `{key}` |
| `/abort` | `{requestId, uploadId, key}`, or `{requestId, name}` if the start response was lost | Any 2xx status |

Start and complete must support replay. A repeated start returns the original identity. A repeated complete for the identical manifest returns the committed key. Serialize abort with start and complete. An abort by request ID must also handle arrival before start so a delayed start cannot leave an orphaned upload. Treat repeated aborts of the same unfinished upload as successful after cleanup. Keep a lifecycle rule for abandoned multipart uploads because browsers can close before cleanup.

Each signing response row can include an optional `checksumSHA256` containing the base64-encoded 32-byte SHA-256 digest of that part. When the signer binds this header to the URL, the browser sends its value as `x-amz-checksum-sha256` on the PUT. Allow that request header in bucket CORS. The server can retain these part checksums for multipart completion. [S3 UploadPart](https://docs.aws.amazon.com/AmazonS3/latest/API/API_UploadPart.html)

Each signed URL must accept a PUT of the raw part body. Expose the S3 `ETag` response header to the browser and allow the application's origin and PUT in bucket CORS. The library preserves the ETag, including quotation marks, and submits parts in ascending order. Browser cookies apply to the same-origin control API. Configure a same-origin endpoint for session-cookie authentication.

## Part sizing and retries

Parts start at 6 MiB and grow to keep the upload within 10,000 parts. A single empty part represents an empty file. Each instance schedules at most five concurrent part uploads across its files and requests up to five URLs per signing call. It slices files on demand as slots open. [S3 multipart limits](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)

Each request can make three attempts, with 100 ms and 200 ms backoff. Network errors, timeouts, HTTP 408, HTTP 429 and server errors can be retried. A recognized S3 expiry response triggers a fresh URL for that part. Permission errors and missing ETags fail the upload and trigger backend cleanup. Never log presigned URLs.

## Development

Use Node 22.13 or later in the Node 22 line, or a current LTS. Run `npm ci`, `npm run typecheck`, `npm run lint` and `npm run coverage`. Coverage gates every shipped source file at 100% statements, branches, functions and lines. Run `npm run build` for the distributable and declarations. The integration suite uses `npx playwright install --with-deps`, followed by `npm run browser`, `npm run bench` and `npm run test:pack`.
