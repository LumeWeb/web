---
@lumeweb/sia-app-access: minor
---

Return `refusal.message` on a failed `authorize()` or `submitRecoveryPhrase()` when the provider declined the command. The message is one capped line with the signed values of an approval link removed, and it never reaches the snapshot, so observers still see `effects`, `failure` and `recovery` alone.
