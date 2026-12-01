// Strict URL sanitizer shared by backend renderers, share renderers, and UI Kit 2 components.
// Browser-safe (no Node builtins or Buffer) so web/build.mjs bundles it cleanly into web/dist/core/.

const CONTROL_RE = /[\u0000-\u001F\u007F]/u;
const UNSAFE_CHARS_RE = /[\s"'<>()\\]/u;
const RELATIVE_PATH_RE = /^\/(?![\/\\])/u;

/**
 * Allow only https://, http://, or (when allowRelative is true) single-slash site-relative paths (/wiki/...).
 * Rejects protocol-relative //evil.example URLs, /\, javascript:, data:, vbscript:, control chars,
 * embedded credentials, whitespace, and HTML/attribute delimiters.
 * @param {unknown} u
 * @param {{ allowRelative?: boolean }} [opts]
 * @returns {string | null}
 */
export function safeUrl(u, { allowRelative = true } = {}) {
  if (typeof u !== 'string') return null;
  if (CONTROL_RE.test(u)) return null;
  const s = u.trim();
  if (!s || UNSAFE_CHARS_RE.test(s)) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) return null;
      if (parsed.username || parsed.password) return null;
      return s;
    } catch {
      return null;
    }
  }
  if (allowRelative && RELATIVE_PATH_RE.test(s)) {
    try {
      const parsed = new URL(s, 'https://atlassian-relative.invalid');
      if (parsed.origin !== 'https://atlassian-relative.invalid') return null;
      return s;
    } catch {
      return null;
    }
  }
  return null;
}
