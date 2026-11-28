# Sia application access

Framework-free Sia authorization and session lifetime for interfaces your application owns. Supply an adapter for your backend; the controller keeps credential saving separate from registration and retains sessions through admitted work.

## Install

```sh
npm install @lumeweb/sia-app-access
# or
pnpm add @lumeweb/sia-app-access
```

The SDK peer is optional, so applications that bring their own adapter install nothing else.

## Create access for an application

```ts
import { createSiaAccess, type SiaAccessAdapter } from "@lumeweb/sia-app-access";

export function applicationAccess<Session>(adapter: SiaAccessAdapter<Session>) {
  return createSiaAccess({
    adapter,
    application: {
      appId: "a".repeat(64),
      name: "My app",
      description: "Application storage",
      serviceUrl: "https://app.example/",
    },
    indexerUrl: "https://indexer.example/",
  });
}
```

Create the controller once during application bootstrap. [The ownership map](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/ownership-map.md) shows which account choices and credential policies stay with your application. [Getting started](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/getting-started.md) covers account choices and session work. [The API reference](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/api.md) lists command outcomes and cancellation effects, and [credential ownership](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/credentials.md) covers custom stores and save recovery.

For SDK 0.2.0, import `createSiaAccess` from `@lumeweb/sia-app-access/sia`. That entry supplies `createSiaAdapter()` when you omit `adapter`, while the root factory above requires one so that custom session types keep working. [Adapters](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/adapters.md) covers SDK setup and resource ownership. Importing the root or creating the default controller does not load the SDK.

Use the optional React 19 [observation hooks and context](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/react.md), pass a renderer to `observeSiaAccess(access, render)` for plain TypeScript, or read the same controller through a [Zustand store](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/stores.md). React observation uses `useSyncExternalStore` without requiring Zustand. The application retains controller lifetime.

Approval, phrase and save-recovery [tasks](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/react.md#task-hooks) bind actions to the committed live interaction. Forms and input errors belong to the application; the optional `/react-hook-form` entry maps phrase-correction outcomes to caller-supplied field messages, as the [React Hook Form example](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/react-hook-form.md) shows. The `/unstorage` entry turns a Unstorage instance into a credential store, which keeps encrypted credentials in storage your application already owns.

Observing a controller does not authorize access and does not dispose it. See the [documentation index](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/README.md) and [test coverage](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/testing.md).

## Run the React example

Run `pnpm run example:react` from this package directory, then open `http://127.0.0.1:4174/`. The example uses synthetic approval and memory-only saving, so never enter a real recovery phrase. [The onboarding walkthrough](https://github.com/LumeWeb/web/blob/develop/libs/sia-app-access/docs/onboarding.md) describes what the example does.

## Development

From the repository root, build the workspace testing dependency before checking this package:

```sh
pnpm --filter=@lumeweb/tsdown-config build:config
pnpm --filter=@lumeweb/sia-testing build
```

From this package directory:

```sh
pnpm run typecheck
pnpm test
pnpm run test:offline
pnpm run lint
pnpm run format:check
pnpm run test:browser:build
pnpm run example:react:build
pnpm run test:browser
pnpm run test:browser --browser=firefox
pnpm run test:contracts
pnpm run test:package
```

Typecheck, source tests and browser fixtures use the access source without a prebuild. Artifact checks use the canonical TypeScript and `tsc-alias` build. Archive consumers run outside the workspace.

Browser tests start Vite fixtures on port 4173 and the standalone example on port 4174, so both ports must be free. They use shared synthetic Sia fixtures for approval and application operations; existing-account phrase matching runs against a controlled adapter instead of the shared protocol. Offline SDK tests run initialization scenarios in separate processes, including a missing Node facade and recovery after an asset failure. These checks do not verify live Sia authorization, saved-account reconnect or worker execution.
