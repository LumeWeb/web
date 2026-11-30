/** Optional peers fail with the install line a consumer needs, not a resolver stack. */
export async function importPeer<T>(
  name: string,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    throw peerFailure(name, error);
  }
}

export function peerFailure(name: string, cause: unknown): Error {
  return new Error(
    `@lumeweb/sia-testing/vitest-browser needs the optional peer "${name}". Install it in the project that runs the browser tests: pnpm add -D ${name}`,
    { cause },
  );
}
