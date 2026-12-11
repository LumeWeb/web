## 0.0.7 (2026-12-11)

### Features

#### Features

- report synthetic shards for packed uploads
- report a packed object's SDK reads
- carry packed shard callbacks over a connection

### Fixes

- keep bytes a failed packed add read
- count an add before its shards are reported
- ignore a throwing shard listener on a connection
- accept the SDK's 256-shard total in the upload mock

## 0.0.6 (2026-11-30)

### Features

#### `createMockPackedSdk(connection, credential, options)` from

`@lumeweb/sia-testing/client` returns the `PackedSdk` shape over an owner
connection, so code that only holds a connection can drive a packed session
instead of hand-writing one. The endpoint answers it with the same direct
simulator, so limits, mutation receipts, the event cursor rule, opaque metadata
copies and the partial-finalize result are unchanged, and the package still
knows nothing about any application's file schema.

## 0.0.5 (2026-11-30)

### Features

#### `mock.packedSdk()` now answers the SDK 0.2 read primitives (`account()`,

`object(id)`, `objectEventSummaries(cursor, limit)`, `deleteObject(id)` and
`appKey().publicKey()`) over the run's whole object store. Metadata stays
opaque bytes and the shared cursor helper in `object-events.ts` keeps one
pagination rule, so downstream specs can verify a destination without this
package knowing any application's file schema.

## 0.0.4 (2026-11-30)

### Features

- Add a `/vitest-browser` entry. Its fixture starts one MSW service worker per test file, gives each test a fresh mock and endpoint, and hands the page the endpoint URL, client path, and credential before closing the endpoint and then the mock.

## 0.0.3 (2026-11-29)

### Fixes

- The vitest peer now requires 5.1.2 or newer.

## 0.0.2 (2026-11-28)

### Fixes

#### Refresh the package READMEs and set `repository.directory` on `sia-testing` and `sia-video-source`.

npm serves the README of the published version, so these pages reach npm with the next release of each package.

## 0.0.1 (2026-11-28)

### Features

- First public release.
