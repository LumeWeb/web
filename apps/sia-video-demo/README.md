# Sia video demo

A Vite and React demo that plays video from Sia through `@lumeweb/sia-video-source` and connects an account through `@lumeweb/sia-app-access`.

## Run the demo

From the repository root, install the workspace and build the libraries the demo imports, since the demo resolves them through their `dist` exports:

```sh
pnpm install
pnpm build
```

Then start the dev server from this directory:

```sh
pnpm dev
```

The server listens on `http://127.0.0.1:5180/`. In this directory, `pnpm build` produces a production bundle that `pnpm preview` serves on port 4180, `pnpm test` runs the unit tests, and `pnpm typecheck` and `pnpm lint` check the source.

## Account access

The demo uses `@lumeweb/sia-app-access` for account approval, recovery phrase checks, registration, and saved-key reconnect. The account controller uses the `@lumeweb/sia-app-access/sia` entry to own its lazy SDK connections and sessions. The auth store persists the confirmed account key as `userKeyHex`, the indexer setting, and sharing credentials, and sharing links open the player without account approval. The controller owns account SDK sessions until logout or an indexer change.

The player gets its native stream service from `src/lib/demoStreamService.ts`, which builds on `createSiaStreamService` from `@lumeweb/sia-video-source/sia` in `src/lib/streamService.ts`. That module reads the live account key and the separate sharing key when video needs them, so startup makes no auth configuration call. Video creates and owns its own SDKs, and a saved account key is not used for playback until access has an active session.

## Browser playback E2E without Sia services

Run `pnpm --filter=@lumeweb/sia-video-demo test:e2e:mock` from the repository root after installing Playwright Chromium and Firefox. The command builds the shared dependencies and runs the production demo UI against the packaged media pipeline.

Each test owns a managed mock run and a private browser context. Listing metadata and worker playback bytes come from the same backend, which checks the sharing seed supplied by the UI and the encrypted worker envelope, so no live Sia endpoint or account is involved. The tests exercise shared-row selection and the visible seek control against real decoded frames: deselecting a row or closing a share must cancel its matching request receipt, and the UI must recover when the object lookup fails once.

The suite selects worker-only playback through the demo's developer controls. Native tests return local MP4 URLs after managed-reader authorization, and they check stream release and worker fallback when native setup fails or is unavailable. SDK streaming service workers stay blocked, and a rejecting browser proxy blocks non-loopback HTTP requests without forwarding them. This covers the demo UI and worker playback, not real host transport or SDK streaming-service-worker compatibility.

`test:e2e:mock:collect` lists the cases without opening a browser or starting a listener. `test:e2e:mock:build` builds the mock-backed demo into `dist-playback` after the library and testing packages are built. Failure output includes media state and the mock server's request history.

## Packed consumer checks

After building `sia-testing` and the shared tsdown config, run `node scripts/check-consumers.mjs` from `libs/sia-testing`. It packs both libraries offline, then type-checks, lints and builds the library and demo playback pages against the packed library. It collects their Chromium and Firefox cases without starting a browser or service, and it checks the packed worker setup entry.

Mock playback does not establish real-SDK compatibility. The library's separate [read-only SDK check](https://github.com/LumeWeb/web/blob/develop/libs/sia-video-source/tests/contract/README.md) requires pre-provisioned objects and explicit endpoint and transfer approval.
