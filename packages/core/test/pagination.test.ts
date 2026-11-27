import { describe, expect, it } from '@jest/globals';
import { decodeCursor, encodeCursor, toPage } from '../src/pagination';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (n: number) => ({
  id: id(n),
  cursor_created_at: `2026-11-27 10:00:00.00000${n}+00`,
});

describe('cursor encoding', () => {
  it('round-trips, keeping microsecond precision', () => {
    const cursor = { createdAt: '2026-11-27 10:00:00.123456+00', id: id(1) };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each(['not-base64-json', encodeCursor({ createdAt: 'x', id: 'not-a-uuid' }), ''])(
    'rejects %p',
    (raw) => {
      expect(decodeCursor(raw)).toBeNull();
    },
  );
});

describe('toPage', () => {
  it('returns a next cursor when more rows exist than the limit', () => {
    const { page, nextCursor } = toPage([row(1), row(2), row(3)], 2);
    expect(page.map((r) => r.id)).toEqual([id(1), id(2)]);
    expect(decodeCursor(nextCursor ?? '')).toEqual({
      createdAt: row(2).cursor_created_at,
      id: id(2),
    });
  });

  it('returns no cursor on the last page', () => {
    expect(toPage([row(1), row(2)], 2).nextCursor).toBeNull();
    expect(toPage([], 2)).toEqual({ page: [], nextCursor: null });
  });
});
