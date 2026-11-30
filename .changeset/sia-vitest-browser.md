---
@lumeweb/sia-testing: minor
---

Add a `/vitest-browser` entry. Its fixture starts one MSW service worker per test file, gives each test a fresh mock and endpoint, and hands the page the endpoint URL, client path, and credential before closing the endpoint and then the mock.
