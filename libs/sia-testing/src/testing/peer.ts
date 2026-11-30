/** Optional peers fail with the install line a consumer needs, not a resolver stack. */
const PEER_RESOLUTION_ERRORS = [
  "ERR_MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
];

export async function importPeer<T>(
  name: string,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    // An installed peer that throws keeps its own error; only a failure to resolve names an install.
    if (isUnresolvedPeer(name, error)) throw peerFailure(name, error);
    throw error;
  }
}

export function peerFailure(name: string, cause: unknown): Error {
  return new Error(
    `@lumeweb/sia-testing/vitest-browser needs the optional peer "${name}". Install it in the project that runs the browser tests: pnpm add -D ${name}`,
    { cause },
  );
}

function isUnresolvedPeer(name: string, error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error))
    return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    typeof code === "string" &&
    PEER_RESOLUTION_ERRORS.includes(code) &&
    typeof message === "string" &&
    message.includes(name)
  );
}
