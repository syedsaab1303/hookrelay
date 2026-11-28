import { decodeCursor, type Cursor } from '@hookrelay/core';
import { badRequest } from '../errors';

/** Decodes an optional `?cursor=` value. A cursor we did not issue is a 400. */
export function parseCursor(raw: string | undefined): Cursor | null {
  if (raw === undefined) return null;
  const cursor = decodeCursor(raw);
  if (cursor === null) throw badRequest('invalid_cursor', 'cursor is not valid');
  return cursor;
}
