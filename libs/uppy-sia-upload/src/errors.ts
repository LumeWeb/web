/** The failures an upload reports, separated from the code that raises them. */

/** Completed encoded shard bytes; parity and padding make the total differ from File.size. */
export interface SiaUploadProgress {
  readonly bytesTotal: number;
  readonly bytesUploaded: number;
}

export interface SiaUploadResult {
  readonly objectId: string;
}

export class SiaUploadCancelledError extends Error {
  constructor() {
    super("Upload cancelled before the object pin started");
    this.name = "SiaUploadCancelledError";
  }
}

export class SiaUploadUncertainError extends Error {
  readonly objectId: string | undefined;

  constructor(objectId?: string, options?: { cause?: unknown }) {
    const base =
      "The remote write may have completed. Check the account before retrying or deleting.";
    // The cause carries the only concrete reason a write failed, and a log that
    // keeps just the message would lose it.
    super(
      options?.cause instanceof Error
        ? `${base} Reason: ${options.cause.message}`
        : base,
      options,
    );
    this.name = "SiaUploadUncertainError";
    this.objectId = objectId;
  }
}
