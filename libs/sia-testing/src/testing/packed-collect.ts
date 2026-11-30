/**
 * Collects one packed source into a single bounded buffer. Direct sessions and
 * connection clients share it so a byte-limit failure and a cancelled reader
 * report the same code, and the limit counts the source's own bytes only.
 */
import { boundedByteView } from "./byte-view.js";
import { ownReaderLifetime } from "./reader-lifetime.js";

const fail = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

export async function collectPackedSource(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
  cleanupError: (error: unknown) => void,
  checkpoint: (bytes: number) => Promise<void> | void = () => undefined,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  const reader = stream.getReader();
  const lifetime = ownReaderLifetime(reader, signal);
  const errors: unknown[] = [];
  let bytes!: Uint8Array;
  let length = 0;
  let complete = false;
  try {
    bytes = new Uint8Array();
    const initial = checkpoint(0);
    if (initial) await initial;
    for (;;) {
      signal.throwIfAborted();
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (error) {
        lifetime.readFailed(error);
        throw error;
      }
      signal.throwIfAborted();
      if (next.done) break;
      let chunk: Uint8Array;
      try {
        chunk = boundedByteView(next.value, limit - length);
      } catch {
        throw fail("limit", "Packed byte allowance exceeded or invalid chunk");
      }
      const needed = length + chunk.length;
      if (needed > bytes.length) {
        // Geometric growth avoids allocating storage for every producer chunk.
        const capacity = Math.min(
          limit,
          Math.max(needed, 1024, bytes.length * 2),
        );
        const grown = new Uint8Array(capacity);
        grown.set(bytes.subarray(0, length));
        bytes = grown;
      }
      bytes.set(chunk, length);
      length = needed;
      const pending = checkpoint(length);
      if (pending) await pending;
    }
    complete = true;
  } catch (error) {
    errors.push(error);
  }
  const cancellation = await lifetime.finish(complete, errors[0]);
  if (cancellation.failed) {
    if (!errors.includes(cancellation.error)) errors.push(cancellation.error);
  }
  if (errors.length) {
    const failure =
      errors.length === 1
        ? errors[0]
        : new AggregateError(
            errors,
            "Packed read and source cancellation failed",
          );
    if (cancellation.failed) cleanupError(failure);
    throw failure;
  }
  return length === bytes.length ? bytes : bytes.slice(0, length);
}
