## 0.1.10 (2026-12-11)

### Fixes

#### Fixes

- show free plan as included, not purchasable
- resolve one free plan consistently
- resolve the free plan for the selected cadence
- tighten free-plan current marker checks

## 0.1.9 (2026-07-08)

### Features

#### Features

- show quota summary and plan feature details

### Fixes

- fix test mocks for lazyIcon and createNamespacedId exports

## 0.1.8 (2026-07-08)

### Features

#### Features

- show quota summary and plan feature details

### Fixes

- fix test mocks for lazyIcon and createNamespacedId exports

## 0.1.7 (2026-06-30)

### Features

#### Features

- add descriptions, Account section, and parentId to routes

### Fixes

- kill stale dev processes and remove hardcoded billing devPort

## 0.1.6 (2026-06-09)

### Fixes

#### Fixes

- extract src-lib for cross-plugin consumption

## 0.1.2 (2026-06-06)

### Fixes

- Rebuild @module-federation/vite patch. The previous version accidentally reverted upstream's initPromise deferral for import:false shared modules, causing loadShare errors (react/compiler-runtime, react/jsx-runtime) in Go-embedded builds where zero-latency serving triggered the race condition.

## 0.1.1 (2026-06-06)

### Fixes

- Patch @module-federation/vite to respect entryFileNames directory for bootstrap file output. Fixes doubled path bug (static/js/static/js/) when bootstrap is emitted to a subdirectory.

## 0.1.0 (2026-06-05)

### Breaking Changes

- Initial release of the billing plugin with subscription management and Stripe integration

### Fixes

- Add missing Go module files (go.mod and handler.go) for portal-plugin-billing
