---
@lumeweb/sia-testing: minor
---

## Features

- report synthetic shards for packed uploads
- report a packed object's SDK reads
- carry packed shard callbacks over a connection

## Fixes

- keep bytes a failed packed add read
- count an add before its shards are reported
- ignore a throwing shard listener on a connection
- accept the SDK's 256-shard total in the upload mock
