# Rehydrate

[![CI](https://github.com/AndrewHYi/rehydrate/actions/workflows/ci.yml/badge.svg)](https://github.com/AndrewHYi/rehydrate/actions/workflows/ci.yml)

Rehydrate is a browser multipart uploader with zero runtime dependencies. Each storage PUT uses the complete URL and SHA-256 checksum issued by the signing server. The browser sends the returned ETag back to the server before advancing. A new tab can recover the receipts and upload only the remaining parts, even when a different task signs the next request.

## Install

Install the package from GitHub at a reviewed commit. The repository ships the compiled ES module and TypeScript declarations, so installation requires no build step.

```sh
npm install 'git+https://github.com/AndrewHYi/rehydrate.git#<full-commit-sha>'
```

## Upload or resume

Configure a same-origin endpoint that implements the protocol below. Obtain the source file again when reopening a tab. Use immutable file identity or content checksums on the backend to ensure the user supplied the same bytes. The demo regenerates a deterministic fixture.

```js
import Rehydrate from '@sublimate-demo/rehydrate';

const uploader = new Rehydrate();
uploader.setup({ endpoint: '/uploads', partSize: 6 * 1024 * 1024 });
const saved = await uploader.findSaved();

// For a new upload, establish the owning session with your application's backend.
// For a recovered upload, keep the original session.
const key = await uploader.add({
  name: file.name,
  file,
  saved,
  progress: fraction => progressBar.value = fraction,
  onSaved: partNumber => showSavedReceipt(partNumber),
});
```

`add()` resolves with the completed key. `onSaved(number, signal)` can pause by returning a promise. A pause should settle when the signal aborts. Closing a tab preserves acknowledged receipts. `cancel()` waits for backend cleanup of an active operation. Use `discard(saved)` to abort a recovered upload before starting it again.

## Backend protocol

Every API call is a same-origin JSON POST with `implementation: "rehydrate"`. Authenticate the browser session, authorize the exact operation, and persist part receipts in shared storage. The package sends no app cookies or Authorization header on storage PUTs.

| Action | Request fields beyond the implementation name | Response |
| --- | --- | --- |
| `resume` | None | JSON `null`, or `{requestId, operationId, key, uploadId, size, partSize, parts}` |
| `start` | `requestId, name, size, partSize` | `{key, uploadId}` |
| `sign` | `requestId, key, uploadId, partNumbers: [n]` | `{urls: [{partNumber, url, checksumSHA256}]}` |
| `checkpoint` | Upload identity, `partNumber, etag` | Success after persisting the receipt |
| `complete` | Upload identity and ordered `parts` | `{key}` |
| `abort` | Upload identity, or `requestId, name` before start returns | Success after cleanup |

A fixed-layout backend that omits the dimensions can supply them explicitly through `findSaved({size, partSize})`. Stored dimensions take precedence.

On resume, lifecycle requests use the saved `operationId` as their `requestId`. Each receipt is a one-based part number with the quoted ETag returned by storage. Permit the checksum request header and expose the ETag through storage CORS. Use a unique operation ID, validate checksums, and make checkpoint and completion requests idempotent. If the tab closes between the PUT and its checkpoint, Rehydrate can upload that same part again. A storage 403 triggers abort. Transport failures leave the operation available for recovery. Set server-side session expiry and a lifecycle rule for abandoned multipart uploads.

The package suite uses a loopback HTTP fixture in Chromium and Firefox. The research project runs the integrated signing backend and verifies the completed image against MinIO. [Demo and verification harness](https://github.com/AndrewHYi/nr-fargate-lb-sign-research)

## Development and releases

Run the checks in the contributor guide. CI builds the TypeScript source, checks the distributed files, enforces unit coverage, tests browser recovery, and installs the packed tarball in an isolated consumer. Each passing run saves that tarball. A version tag runs the same checks and publishes a GitHub Release with the tarball and its SHA-256. [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
