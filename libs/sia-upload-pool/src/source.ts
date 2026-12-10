/**
 * The reader a commit pulls from, and what it produced.
 *
 * The wrapper holds the source to the size the caller declared, and `add`
 * resolves with the bytes it accepted, so the batch compares that figure with
 * what the source produced. A port stages every byte it is handed, so a source
 * that broke its declared size would spend the group's commit on bytes no item
 * planned; refusing it here fails that item's `add` instead of the group.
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

/** Holds a source stream to its declared size while counting what it produced. */
export function countedSource(
  source: ReadableStream<Uint8Array>,
  size: number,
): CountedSource {
  let produced = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    flush(controller) {
      if (produced !== size)
        controller.error(
          new Error(
            `A source produced ${produced} bytes for an item declared as ${size}`,
          ),
        );
    },
    transform(chunk, controller) {
      produced += chunk.byteLength;
      // The chunk that crossed the bound is dropped rather than forwarded: a
      // port that never sees it stages nothing it would have to give back.
      if (produced > size) {
        controller.error(
          new Error(
            `A source produced more than the ${size} bytes declared for it`,
          ),
        );
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return {
    produced: () => produced,
    stream: source.pipeThrough(counter),
  };
}
