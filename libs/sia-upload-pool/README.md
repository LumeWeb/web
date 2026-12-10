# Sia upload pool

`@lumeweb/sia-upload-pool` decides how many Sia uploads one device can run at
once, packs a set of files into those uploads, and reports progress for each
upload. It carries the budget arithmetic and the packing rules, so an uploader
in a browser, a Uppy plugin, and a background importer share one answer instead
of each guessing.

The package takes a session, not an account: it never creates one, never touches
credentials, and never imports the Sia WASM module at runtime. The caller hands
in an object with `uploadPacked`, `updateObjectMetadata` and `pinObject`, which
the Sia SDK, a test double and a future worker proxy all satisfy.

## Install

```sh
npm install @lumeweb/sia-upload-pool
```

The package is ESM-only and has no runtime dependencies.

## How much the device can run

Two numbers come out of the device: `commits`, the uploads allowed in flight,
and `slabDepth`, the slab buffers each upload may hold. Both follow from memory,
because an upload holds the slab it is filling plus the one it is sending, and a
Sia slab is 120 MiB of shard buffers.

```ts
import { SLAB_BYTES, readDeviceSignals, writeBudget } from "@lumeweb/sia-upload-pool";

const budget = writeBudget(readDeviceSignals(), { slabBytes: SLAB_BYTES });
// { bufferBytes, commits, slabDepth, overBudget }
```

Commits are chosen before depth: a run of small files waits on per-commit work
(filling, sealing, pinning), so a second commit buys more than a deeper buffer.
A device that reports no memory at all is read as 4 GiB. `probeFloor` exists for
the browsers that report nothing: a caller that can allocate two commits asks
the allocator and passes the answer as `floorBytes`.

## Packing

`runUploadBatch` fills groups of `DEFAULT_GROUP_BYTES` (four slabs of payload,
160 MiB) by best fit unless the caller passes `groups.maxBytes`, so small files
share slabs instead of each occupying one. A file larger than a group gets its
own.

## Running the batch

`runUploadBatch` takes the items, the budget and the session, and returns one
outcome per item in input order.

```ts
import { runUploadBatch } from "@lumeweb/sia-upload-pool";

const outcomes = await runUploadBatch(items, {
  session,
  commits: budget.commits,
  slabDepth: budget.slabDepth,
  onProgress: (progress) => {
    // progress.items names the files in the commit progress.encodedBytesUploaded covers.
  },
});
```

A commit's pins run after its finalize and no longer hold the commit permit, so
the next commit fills while the previous one pins. A pin is one indexd call that
holds no slab buffer; up to four run at once across the batch.

An outcome is one of:

- `{ ok: true, objectId }` after the pin was acknowledged.
- `{ ok: false, cancelled: true }` when the item was withdrawn before it was added.
- `{ ok: false, committed: false, retryable, error }` when the write was refused
  before it reached a commit, so retrying is safe. `retryable` is `false` for an
  empty file, for a metadata getter that threw, and for an `add` failure the
  caller's `isRetryable` predicate rejects.
- `{ ok: false, committed: true, acknowledgedObjectIds, error }` when a commit or
  a pin failed after it may have landed. Retrying automatically is not safe, and
  the outcome is never reported as a clean failure. `acknowledgedObjectIds` is
  empty when the SDK returned a different number of objects than the commit
  added, because the counts no longer name which object belongs to which item.

The batch holds each source to the size the caller declared, in both
directions, so a file whose stream produced more or fewer bytes than
`item.size` fails its own `add` and only that item. An `add` that rejects
registers no object, so the rest of the group commits.

An `add` that returns a count which differs from what the stream produced is
different: the handle took the bytes, so finalize would hand back an object no
item owns. That refuses the whole commit, and the group's items come back
`committed: false, retryable: true` with nothing committed.

`isRetryable` defaults to `true`, because a failed `add` registers no object and
a repeat costs bandwidth rather than creating a second object. Pass a predicate
if your session throws an error that proves nothing was sent; the package cannot
recover that distinction from an untyped throw.

A port that refuses `onShardUploaded` (a worker proxy cannot send a function
across its boundary) still uploads: the first refusal opens the commit again
without the callback, progress stops for the rest of the batch, and
`onProgressUnavailable` is called once so a caller can stop waiting for events
that will not arrive.

## What this does not promise

The tests run against a synthetic SDK. Nothing here proves host behaviour,
throughput, native correctness against storage hosts, or that a reported
acknowledgement means the data is retained. Progress counts completed shard
acknowledgements, not bytes a host has durably stored.

Metadata is read before the upload starts, so a value derived from the bytes,
such as a content hash, needs a pass over the file before the batch is called.
Once a group's pins settle the batch frees the handles it held, and a later
metadata write to that object has to open it again by id.
