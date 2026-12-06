# Uppy Sia upload

`@lumeweb/uppy-sia-upload` uploads local browser `File` objects through an application's existing Sia account controller. It does not connect accounts, store credentials, or own the SDK. An acknowledged `pinObject` call completes the Uppy upload, though indexd can delay listing the object until the current second ends. A pin acknowledgement does not promise that hosts keep the data forever.

The package is private to this workspace at version 0.0.0 and is not on npm. Consumers install it with a workspace dependency.

```ts
import Uppy, { type Meta } from "@uppy/core";
import SiaUpload, { type SiaUploadBody } from "@lumeweb/uppy-sia-upload";
import { createSiaAccess } from "@lumeweb/sia-app-access/sia";

const access = createSiaAccess({
  application: appMetadata,
  credentials: appCredentialStore,
  indexerUrl,
});
// Connect or register the account through the application's own access flow.
const uppy = new Uppy<Meta, SiaUploadBody>();
uppy.use(SiaUpload, { access });

// A file browser and any other account feature use the same controller.
await access.withSession(async (sdk) => {
  const object = await sdk.object(objectId);
  try {
    return object.size();
  } finally {
    object.free();
  }
});
```

An app can pass `metadata: (file: File) => Uint8Array | Promise<Uint8Array>` to set encrypted object metadata before pinning. This package defines no metadata schema and no feed protocol. Uppy receives only `{ objectId }` in the response body and a synthetic `200` status that its response shape requires; it never receives the SDK, account key, or object handle.

## How a batch is uploaded

The plugin hands the local files from one Uppy batch to `@lumeweb/sia-upload-pool`, which reads the device's memory signals to choose how many packed commits to run and how many slabs to buffer, then groups the files into those commits, largest first. Each group is one packed upload: the SDK places its files' bytes in shared slabs, finalizes, and returns one object per file, and the plugin pins each object separately and reports its object ID. Pass `pool: { commits, slabDepth }` to override the budget for one plugin instance. `uploadToSia` uploads one file as a single-item batch.

Both paths report completed encoded shard bytes against the expected encoded size, which includes parity and padding, and a repeated shard acknowledgement does not advance the bar again. A batch reports progress per commit rather than one fraction for the whole batch, and a file only hears about the commit that carries it. Uppy converts that fraction to the file's source size, so its `bytesUploaded` is a file-equivalent value rather than network bytes.

The transfer bar can reach 100% before `pinObject` acknowledges the object, and Uppy marks each file complete only after its pin acknowledges. A failed pin can therefore leave a full transfer bar on a failed file. Progress does not promise lasting host retention.

A batch is bound to the account that was active when it starts, and files not yet pinned fail if that account changes. A removed queued file is skipped even if its ID is reused, so upload its replacement in a new batch. A removed file that is re-added while its native call is active waits for that call to finish before another attempt can start. Remote Uppy providers, empty files, Node buffers and generic blobs are not supported: indexd rejects objects with no slabs, so empty files fail before upload. Keep the access controller alive while uploads run, and await disconnect outside any admitted work.

## Cancellation and uncertain writes

Cancellation or file removal stops Uppy from reporting a late success. The plugin cancels the packed upload when all files stop, but a packed upload or pin already in flight can still finish, and the direct `uploadToSia` helper does not interrupt a native upload.

Before `pinObject` starts, upload failures keep their cause and cancellation reports `SiaUploadCancelledError`. Neither creates a pinned object, so the file can be retried. Unattached slabs remain until they are pruned; this package does not request pruning.

Once `pinObject` starts, a lost response may hide a committed object. The package reports `SiaUploadUncertainError` instead of retrying or deleting it, and the plugin blocks that Uppy file ID under its original account public key, including after reconnection. A different account can upload a file with the same ID.

Pass `onUncertain: (file, error, sessionId) => void` to receive uncertain outcomes even after cancellation or file removal. The callback receives the original account session ID and `error.objectId` when it is known, and a thrown callback error is logged without changing the upload outcome. The application must reconcile an uncertain write under the same account with an authenticated object lookup and its own expected object identity before offering another attempt. Once a retry is safe, call `await uppy.getPlugin<SiaUpload>("SiaUpload")?.clearUncertain(fileId)` while that account is active; the method borrows the current SDK to identify its public key and returns whether it cleared a blocked ID. It does not delete a remote object.

Reconnecting to the same account does not clear an uncertain outcome, and a missing object while an earlier pin is still running is not proof that it cannot commit later. Removing or destroying Uppy does not close the account controller.

## Checks

Build the workspace dependencies first:

```sh
pnpm --filter @lumeweb/sia-testing build
pnpm --filter @lumeweb/sia-session build
pnpm --filter @lumeweb/sia-app-access build
```

Then run `test`, `typecheck`, `build`, `lint`, or `test:package` through `pnpm --filter @lumeweb/uppy-sia-upload`. The integration tests use the packed SDK mock from Sia testing for staged uploads, pins and lost replies, and the other tests check handle cleanup with a WASM-shaped fake. These checks do not establish behavior against a deployed indexd, live storage hosts, or a real account.
