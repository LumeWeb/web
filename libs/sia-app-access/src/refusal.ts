/** Refusals keep a provider's wording for one command after stripping signed values. */
import type { AccessRefusal } from "./access-types.ts";

/** Approval links carry signed values; a message is short and never a query dump. */
const messageLimit = 300;
/** A separator as it arrives in a URL, an HTML attribute or an escaped JSON body. */
const separator = String.raw`[?&]|&amp;|%3F|%26|\\u0026`;
const signedField = /"(?:sc|ss|sv)"\s*:\s*"[^"]*"/gi;
/** A signed value runs to the next separator, whitespace or quote. */
const signedQuery = new RegExp(
  String.raw`(?:${separator})(?:sc|ss|sv)=[^&\s"'<>]*`,
  "gi",
);
/** An adapter answering outside its contract uses our words, not a provider's. */
export class InvalidValidationResponse extends Error {
  constructor() {
    super("Invalid validation response");
    this.name = "InvalidValidationResponse";
  }
}

export function refusalFrom(error: unknown): AccessRefusal | undefined {
  if (error instanceof InvalidValidationResponse) return undefined;
  const text =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : undefined;
  if (text === undefined) return undefined;
  // Logs and multi-line provider bodies would otherwise reach a rendered result.
  const line = text
    .replace(/\s+/g, " ")
    // A stripped leading parameter leaves the query marker for the parameters
    // after it; without this, "?sc=abc&page=2" reads back as "&page=2".
    .replace(signedQuery, (match) => (match.startsWith("?") ? "?" : ""))
    .replace(signedField, "")
    .replace(/\?&(?:amp;)?/g, "?")
    .replace(/[?&](?=\s|$)/g, "")
    .replace(/,\s*(?=[,}\]])/g, "")
    .replace(/([{[])\s*,/g, "$1")
    .trim();
  if (!line) return undefined;
  return {
    message:
      line.length > messageLimit
        ? `${line.slice(0, messageLimit - 1).trimEnd()}…`
        : line,
  };
}
