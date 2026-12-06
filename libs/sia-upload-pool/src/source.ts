/**
 * The reader a commit pulls from, and what it produced.
 *
 * `add` resolves with the bytes it accepted, so the batch compares that figure
 * with what the source produced. A source that produced fewer bytes than
 * declared would otherwise commit a short object without anyone noticing.
 */

export interface CountedSource {
  /** Bytes the stream has produced so far. */
  produced(): number;
  readonly stream: ReadableStream<Uint8Array>;
}

/** Throws when a declared size cannot describe a stream. */
export function checkSourceSize(id: string, size: number): void {
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error(`Item size is unusable for ${id}`);
}

/** Wraps a source stream so the batch can see how many bytes it produced. */
export function countedSource(
  source: ReadableStream<Uint8Array>,
): CountedSource {
  let produced = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      produced += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return {
    produced: () => produced,
    stream: source.pipeThrough(counter),
  };
}
