## 0.0.3 (2026-12-01)

### Features

- Return `refusal.message` on a failed `authorize()` or `submitRecoveryPhrase()` when the provider declined the command. The message is one capped line with the signed values of an approval link removed, and it never reaches the snapshot, so observers still see `effects`, `failure` and `recovery` alone.

## 0.0.2 (2026-11-28)

### Fixes

#### Refresh the package READMEs and set `repository.directory` on `sia-testing` and `sia-video-source`.

npm serves the README of the published version, so these pages reach npm with the next release of each package.

## 0.0.1 (2026-11-28)

### Features

- First public release.
