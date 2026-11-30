---
"@lumeweb/sia-testing": minor
---

`mock.packedSdk()` now answers the SDK 0.2 read primitives (`account()`,
`object(id)`, `objectEventSummaries(cursor, limit)`, `deleteObject(id)` and
`appKey().publicKey()`) over the run's whole object store. Metadata stays
opaque bytes and the shared cursor helper in `object-events.ts` keeps one
pagination rule, so downstream specs can verify a destination without this
package knowing any application's file schema.
