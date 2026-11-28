import { describe, expect, it } from '@jest/globals';
import { MAX_SNIPPET_BYTES, sanitizeSnippet } from '../src/sanitize';

describe('sanitizeSnippet', () => {
  it('keeps normal text, tabs and newlines', () => {
    expect(sanitizeSnippet('{"error":"boom"}\n\tline 2')).toBe('{"error":"boom"}\n\tline 2');
  });

  it('removes control characters (terminal escapes, NUL, CR, DEL, C1)', () => {
    expect(sanitizeSnippet('a\u0000b\u001b[31mred\u001b[0m\r\u007f\u0085c')).toBe('ab[31mred[0mc');
  });

  it('caps the result at 2 KB of UTF-8', () => {
    expect(MAX_SNIPPET_BYTES).toBe(2048);
    const out = sanitizeSnippet('x'.repeat(10_000));
    expect(Buffer.byteLength(out, 'utf8')).toBe(2048);
  });

  it('does not leave half a multi-byte character at the cut', () => {
    // "☕" is 3 bytes in UTF-8: 1 + 3 + 3 = 7 bytes, cut at 5 must keep only "a☕".
    expect(sanitizeSnippet('a☕☕', 5)).toBe('a☕');
  });
});
