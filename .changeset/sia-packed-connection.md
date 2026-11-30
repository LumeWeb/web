---
@lumeweb/sia-testing: minor
---

`createMockPackedSdk(connection, credential, options)` from
`@lumeweb/sia-testing/client` returns the `PackedSdk` shape over an owner
connection, so code that only holds a connection can drive a packed session
instead of hand-writing one. The endpoint answers it with the same direct
simulator, so limits, mutation receipts, the event cursor rule, opaque metadata
copies and the partial-finalize result are unchanged, and the package still
knows nothing about any application's file schema.
