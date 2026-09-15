/**
 * Opaque cursor pagination — docs/05-API.md "Pagination": "Use opaque
 * cursors... The server uses keyset predicates rather than OFFSET." The
 * cursor a client receives/sends is a base64url-encoded JSON blob; its
 * shape is an internal implementation detail (a sort-tuple), never
 * something a client is expected to construct or interpret itself.
 */

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Returns `null` for a missing, malformed, or unparseable cursor rather
 * than throwing — an invalid cursor is treated as "start from the
 * beginning," never a 500. */
export function decodeCursor<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}
