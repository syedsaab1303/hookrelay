import { z } from 'zod';

/**
 * Cursor (keyset) pagination for list endpoints, newest first.
 *
 * The cursor holds the last row's (created_at, id). The next page is
 * `WHERE (created_at, id) < (cursor.createdAt, cursor.id) ORDER BY created_at DESC, id DESC`.
 * Unlike OFFSET, this stays fast on deep pages and does not skip or repeat rows when new rows arrive.
 *
 * `createdAt` is PostgreSQL's own text form of the timestamp (microsecond precision). A JS Date only
 * keeps milliseconds, and rounding the cursor would silently skip rows created in the same millisecond.
 */
export interface Cursor {
  createdAt: string;
  id: string;
}

const cursorSchema = z.object({ createdAt: z.string().min(1).max(64), id: z.uuid() });

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Returns null for anything that is not a cursor we issued. */
export function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const result = cursorSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * Splits `rows` (fetched with LIMIT limit + 1) into the page and the cursor for the next page.
 * Each row must carry `cursor_created_at` (the `created_at::text` column) and `id`.
 */
export function toPage<Row extends { id: string; cursor_created_at: string }>(
  rows: Row[],
  limit: number,
): { page: Row[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({ createdAt: last.cursor_created_at, id: last.id })
      : null;
  return { page, nextCursor };
}
