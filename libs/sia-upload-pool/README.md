# Sia upload pool

`@lumeweb/sia-upload-pool` decides how many Sia uploads one device can run at
once, packs a set of files into those uploads, and reports progress for each
one.

The package takes a session, not an account: it never creates one, never touches
credentials, and never imports the Sia WASM module at runtime. The caller hands
in an object with `uploadPacked`, `updateObjectMetadata` and `pinObject`, which
the Sia SDK, a test double and a worker proxy all satisfy.

## Install

```sh
npm install @lumeweb/sia-upload-pool
```

The package is ESM-only and has no runtime dependencies.

## How much the device can run

Two numbers come out of the device: `commits`, the uploads allowed in flight,
and `slabDepth`, the slab buffers each upload may hold. Both follow from memory,
because an upload holds the slab it is filling plus the one it is sending.

A slab is 10 data shards and 20 parity shards of 4 MiB each (`SECTOR_BYTES`), so
it occupies 120 MiB of shard buffers (`SLAB_BYTES`) and carries 40 MiB of payload
(`OPTIMAL_DATA_BYTES`). File size does not change what an upload holds. Running
two commits holds twice as much.

```ts
import { SLAB_BYTES, readDeviceSignals, writeBudget } from "@lumeweb/sia-upload-pool";

const budget = writeBudget(readDeviceSignals(), { slabBytes: SLAB_BYTES });
// { bufferBytes, commits, slabDepth, overBudget }
```

Commits are chosen before depth: a run of small files waits on per-commit work
(filling, sealing, pinning), so a second commit gains more than a deeper buffer.
The buffers may claim a sixteenth of the reported memory, clamped between a
floor and a ceiling. The floor is 128 MiB or one commit's peak, whichever is
larger, and the ceiling is 904 MiB. Commits stop at three and depth at five.

A device that reports no memory is read as 4 GiB, which buys one commit. Safari
and Firefox report nothing, so a caller that can allocate asks the allocator
instead: `probeFloor(fits, commitBytes)` returns `commitBytes` when `fits()` is
true and `undefined` otherwise, and that answer goes to `floorBytes`.

`overBudget` is true when the ceiling leaves less than one commit's smallest
peak, since nothing lowers the cost of a single commit.

`commitPeakBytes(slabDepth)` gives the bytes one commit may hold, which is the
depth it buffers plus one set being sent.

## Packing

`planUploadGroups(items, limits)` fills each group by best fit, largest file
first, up to `limits.maxBytes` of payload and `limits.maxItems` files. The same
input always yields the same groups.

`runUploadBatch` plans with `DEFAULT_GROUP_BYTES`, four slabs of payload (160
MiB), and `DEFAULT_MAX_ITEMS`, 10,000, unless the caller passes `groups`. Small
files share slabs this way, because a partial slab is padded and costs its full
payload in the indexer's accounting. A file larger than one group gets its own
group. An empty file never reaches a group, because the batch refuses it before
planning: indexd rejects an object with no slabs.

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
    // progress.items lists the files this commit still holds.
  },
});
```

A commit's pins run after its finalize and hold no commit permit, so the next
commit fills while the previous one pins. A pin is one indexd call that holds no
slab buffer, and up to four run at once across the batch. A later commit can
finalize while an earlier commit's pins are still waiting, so pin completion does
not follow commit order.

`createWritePool(limit)` is the permit pool behind the commits, exported for a
caller that runs its own. Waiters run in the order they asked, and nothing is
refused or dropped. A limit below one is read as one; a limit that is not a
finite number throws.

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

The caller supplies each item's bytes with `open()` and its object metadata with
`metadata()`. Metadata is read before the write, and the bytes are copied, so a
getter that reuses one buffer across items is safe.

## Progress

`onProgress` receives a `GroupProgress` for the commit that is running:
`encodedBytesTotal`, `encodedBytesUploaded`, `items`, `slabs` and `slabsSent`.
Bytes are shard bytes after encoding, so the total counts parity and the padding
of a trailing slab. A shard reported twice by a host retry is counted once.
`items` lists the files the commit still holds, so a file that settles drops out
and the total shrinks with it.

A port that refuses `onShardUploaded` still uploads. A worker proxy cannot send a
function across its boundary, so the first refusal opens the commit again
without the callback. Progress then stops for the rest of the batch, and
`onProgressUnavailable` is called once so the caller can stop waiting for events
that will not arrive.

## Refused writes and retries

The batch holds each source to the size the caller declared, so a stream that
produces more or fewer bytes than `item.size` fails its own `add`, not the group.
An `add` that rejects registers no object, so the rest of the group commits.
`countedSource(stream, size)` enforces that bound, and `checkSourceSize(id, size)`
rejects a size that cannot describe a stream before it is opened.

An `add` that returns a count that differs from what the stream produced fails
the group instead: the handle took the bytes, so finalize would hand back an
object no item owns. The group's items then come back
`committed: false, retryable: true` with nothing committed.

`isRetryable` defaults to `true`, because a failed `add` registers no object and
a repeat costs bandwidth rather than creating a second object. Pass a predicate
if your session throws an error that proves nothing was sent; the package cannot
recover that distinction from an untyped throw.

## What this does not promise

The tests run against a synthetic SDK and a hand-written session double. Nothing
here proves host behaviour, throughput, or that an acknowledged pin means a host
keeps the data. Progress counts acknowledged shards, not stored bytes.

Two limits stay with the caller. A value derived from the bytes, such as a content
hash, needs a pass over the file before the batch runs, because metadata arrives
before the read starts. Once a group's pins settle the batch frees the handles it
held, so a later metadata write opens the object again by id.

## Checks

Build the workspace testing dependency first:

```sh
pnpm --filter=@lumeweb/sia-testing build
```

From this package directory:

```sh
pnpm run typecheck
pnpm test
pnpm run lint
pnpm run format:check
pnpm run test:package
```

`test:package` builds the package and imports the built entry from outside the
source tree. These checks prove nothing about a deployed indexd or live storage
hosts.
