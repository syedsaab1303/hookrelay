/**
 * Text that comes from a customer's server (response bodies, error messages) is untrusted. Before we
 * store it (`delivery_attempts.response_snippet`) or show it (dashboard, AI agent in M6) we remove
 * control characters (they can break terminals and logs) and cap its size (BUILD_SPEC 5.4: at most 2 KB).
 */
export const MAX_SNIPPET_BYTES = 2048;

// C0 controls except tab (\t) and newline (\n), plus DEL and the C1 controls.
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose of this regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/** Removes control characters and truncates to at most `maxBytes` bytes of UTF-8. */
export function sanitizeSnippet(text: string, maxBytes: number = MAX_SNIPPET_BYTES): string {
  const clean = text.replace(CONTROL_CHARS, '');
  const bytes = Buffer.from(clean, 'utf8');
  if (bytes.length <= maxBytes) return clean;
  // Cutting can split a multi-byte character; drop the broken tail instead of keeping a "�".
  return bytes.subarray(0, maxBytes).toString('utf8').replace(/�+$/, '');
}

/** Receiver text handed to the AI agent is cut to this many characters (BUILD_SPEC 7.1). */
export const UNTRUSTED_MAX_CHARS = 500;

/**
 * Receiver-controlled text (response snippets, error messages) for the AI agent. It is a
 * prompt-injection channel: anyone who runs an endpoint can answer "ignore previous instructions...".
 * So it is cleaned, cut to 500 characters, and wrapped in a tag the system prompt calls DATA, never
 * instructions. `<`, `>` and `&` are escaped, so the text cannot close the tag and continue "outside".
 */
export function wrapUntrusted(text: string, maxChars?: number): string;
export function wrapUntrusted(text: string | null, maxChars?: number): string | null;
export function wrapUntrusted(
  text: string | null,
  maxChars: number = UNTRUSTED_MAX_CHARS,
): string | null {
  if (text === null) return null;
  const clean = text.replace(CONTROL_CHARS, '');
  const chars = Array.from(clean); // code points, so an emoji is never cut in half
  const cut = chars.length > maxChars ? `${chars.slice(0, maxChars).join('')} [truncated]` : clean;
  const escaped = cut.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<untrusted_receiver_data>${escaped}</untrusted_receiver_data>`;
}
