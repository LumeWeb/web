# Uppy Sia upload

`@lumeweb/uppy-sia-upload` uploads local browser `File` objects through a Sia
account the application already controls. It does not connect accounts, store
credentials, or own the SDK.

## Install

```sh
npm install @lumeweb/uppy-sia-upload
```

It needs `@uppy/core`, `@siafoundation/sia-storage`, `@lumeweb/sia-app-access`
and `@lumeweb/sia-upload-pool`, all declared as peers.

## Add the plugin to Uppy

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
```

Keep the access controller alive while uploads run, and await a disconnect
outside any admitted work. Other account features use the same controller; see
[the access documentation](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/README.md).

## Pin, response body, and metadata

An acknowledged `pinObject` call completes the Uppy upload. indexd can delay
listing the object until the current second ends, and an acknowledgement is not a
promise that hosts keep the data.

Uppy receives `{ objectId }` in the response body and a `200` status, which its
response shape requires. It never receives the SDK, the account key, or an object handle.

Pass `metadata: (file: File) => Promise<Uint8Array> | Uint8Array` to set encrypted
object metadata before pinning. The package defines no metadata schema and no
feed protocol.

## How a batch is uploaded

The plugin hands the local files from one Uppy batch to
`@lumeweb/sia-upload-pool`. The pool reads the device's memory signals for the
commit count and buffer depth, then groups the files into those commits, largest
first.

Each group is one packed upload: the SDK places its files' bytes in shared slabs,
finalizes, and returns one object per file. The plugin pins each object and
reports its object ID. Pass `pool: { commits, slabDepth, groupBytes }` to override
the budget or the group size for one plugin instance.

`uploadToSia(access, file, options)` uploads one file as a single-item batch and
accepts `metadata`, `onProgress` and `signal`.

Progress counts completed encoded shard bytes against the expected encoded size,
which includes parity and padding. A shard that a host retries counts once. A
batch reports each commit separately rather than one fraction for the batch. A
file only receives progress from the commit that carries it. Uppy converts that fraction to
the file's source size, so `bytesUploaded` is a file-equivalent value, not
network bytes.

The bar can reach 100% before `pinObject` acknowledges the object, and Uppy marks
each file complete only after its pin acknowledges. A failed pin can therefore
leave a full bar on a failed file.

Remote Uppy providers, empty files, Node buffers and generic blobs are not
supported. indexd rejects objects with no slabs, so an empty file fails before
upload.

## Removal and account changes

A batch is bound to the account that was active when it starts, and files not yet
pinned fail if that account changes. A removed queued file is skipped, even when
Uppy reuses its ID, so upload its replacement in a new batch. If the ID is reused
while its native call is still running, the new file waits for that call to
finish before another attempt starts.

## Cancellation and uncertain writes

Cancellation or file removal stops Uppy from reporting a late success. The plugin
cancels the packed upload once every file stops, but a packed upload or a pin
already in flight can still finish. The direct `uploadToSia` helper does not
interrupt a native upload.

Before `pinObject` starts, a failure keeps its cause and cancellation reports
`SiaUploadCancelledError`. Neither creates a pinned object, so the file can be
retried. Unattached slabs stay until they are pruned, and this package does not
request pruning.

Once `pinObject` starts, a lost response may hide a committed object. The package
reports `SiaUploadUncertainError` instead of retrying or deleting it, and the
plugin blocks that Uppy file ID under its original account public key, including
across a reconnect. A different account can upload a file with the same ID.

Pass `onUncertain: (file, error, sessionId) => void` to receive uncertain
outcomes even after cancellation or removal. The callback gets the original
account session ID and `error.objectId` when it is known; a thrown callback error
is logged and does not change the outcome. Reconcile the write under the same
account first: look the object up with an authenticated request, and check it
against the identity you expect. Once a retry is safe, call
`await uppy.getPlugin<SiaUpload>("SiaUpload")?.clearUncertain(fileId)` while that
account is active. The method borrows the current SDK to identify its public key
and returns whether it cleared a blocked ID. It does not delete a remote object.

Reconnecting to the same account does not clear an uncertain outcome, and a
missing object while an earlier pin is still running does not prove it cannot
commit later. Removing or destroying Uppy does not close the account controller.

## Checks

Build the workspace dependencies first:

```sh
pnpm --filter @lumeweb/sia-testing build
pnpm --filter @lumeweb/sia-session build
pnpm --filter @lumeweb/sia-app-access build
```

Then run `test`, `typecheck`, `build`, `lint`, `format:check` or `test:package`
through `pnpm --filter @lumeweb/uppy-sia-upload`.

The integration tests use the packed SDK mock from Sia testing for staged
uploads, pins and lost replies. The other tests check handle cleanup with a
WASM-shaped fake. These checks do not establish behavior against a deployed
indexd, live storage hosts, or a real account.
