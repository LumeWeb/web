/** Refusals keep a provider's wording for one command after stripping signed values. */
import type { AccessRefusal } from "./access-types.ts";

/** Approval links carry signed values; a message is short and never a query dump. */
const messageLimit = 300;
const signedValue = /[?&](?:sc|ss|sv)=[^&\s]*/g;

export function refusalFrom(error: unknown): AccessRefusal | undefined {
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
    .replace(signedValue, (match) => (match.startsWith("?") ? "?" : ""))
    .replace(/\?&/g, "?")
    .replace(/[?&](?=\s|$)/g, "")
    .trim();
  if (!line) return undefined;
  return {
    message:
      line.length > messageLimit
        ? `${line.slice(0, messageLimit - 1).trimEnd()}…`
        : line,
  };
}
