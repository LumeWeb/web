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
