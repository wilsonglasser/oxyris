/**
 * Human-readable text for anything a `catch` hands over.
 *
 * Tauri commands reject with their serialized error enum — a plain
 * `{ code, message }` object, not an `Error` — so `String(e)` renders it as
 * "[object Object]". `message` is usually a string, but struct variants
 * (e.g. `too_large { size, max }`) carry an object, and unit variants carry
 * nothing at all.
 */
export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  if (typeof e === "object" && e !== null) {
    const { code, message } = e as { code?: unknown; message?: unknown };
    const detail =
      typeof message === "string"
        ? message
        : message === undefined || message === null
          ? ""
          : JSON.stringify(message);
    if (typeof code === "string") return detail ? `${code}: ${detail}` : code;
    if (detail) return detail;
    try {
      return JSON.stringify(e);
    } catch {
      /* fall through */
    }
  }
  return String(e);
}
