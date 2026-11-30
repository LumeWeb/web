/** Bounded JSON request bodies for mock operations whose payload is not raw bytes. */
const limit = 16_384;

export async function readJsonBody(
  body: null | ReadableStream<Uint8Array>,
  signal: AbortSignal,
  message = "Invalid request body",
): Promise<Record<string, unknown>> {
  const invalid = (): never => {
    throw Object.assign(new Error(message), { code: "invalid-input" });
  };
  signal.throwIfAborted();
  if (!body) return invalid();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let cancellation: Promise<void> | undefined;
  const failures: unknown[] = [];
  let value: Record<string, unknown> | undefined;
  const cancel = () => {
    cancellation ??= reader.cancel(signal.reason);
    void cancellation.catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) invalid();
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      invalid();
    value = parsed as Record<string, unknown>;
  } catch (error) {
    failures.push(error);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    try {
      await cancellation;
    } catch (error) {
      if (!failures.includes(error)) failures.push(error);
    } finally {
      reader.releaseLock();
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      "Request body read and cancellation failed",
    );
  return value!;
}
