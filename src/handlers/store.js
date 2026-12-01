// Result persistence on top of @forge/kvs (injectable so tests run without @forge/* installed).
// Key layout:
//   result:${product}:${id}                      → the report JSON (kept < 200 KB by dropping original_excerpt)
// Audit records live in the separate `audit` entity store (src/audit/auditStore.js); this module no
// longer writes the legacy `audit:*` KVS keys.
// Keys must match /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/ — every id/product is sanitised before use.

const KEY_RE = /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/;
const MAX_BYTES = 200 * 1024; // Forge kvs values must stay small; keep JSON under 200 KB.

function byteLen(v) {
  return Buffer.byteLength(JSON.stringify(v ?? null), 'utf8');
}

/** Replace anything outside the allowed key alphabet; never return an empty/whitespace-only part. */
export function sanitiseKeyPart(part) {
  const clean = String(part ?? '').replace(/[^a-zA-Z0-9:._\s-#]/g, '_').trim();
  return KEY_RE.test(clean) && clean ? clean : 'unknown';
}

const MD_TRUNCATED_NOTE = '\n\n_(Markdown report truncated to stay under 200 KB KVS limit)_';

function sliceUtf8(str, maxBytes, suffix = '') {
  const raw = String(str ?? '');
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  const cps = Array.from(raw);
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(cps.slice(0, mid).join(''), 'utf8') <= budget) lo = mid;
    else hi = mid - 1;
  }
  return `${cps.slice(0, lo).join('')}${suffix}`;
}

/** Drop heavy fields / markdown / rows iteratively until the JSON form fits strictly under the 200 KB cap. */
function trimToSize(value) {
  if (byteLen(value) < MAX_BYTES) return value;
  let out = value && typeof value === 'object' ? { ...value } : value;
  if (!out || typeof out !== 'object') return out;

  if (Array.isArray(out.rows)) {
    out = { ...out, rows: out.rows.map(({ original_excerpt, ...rest }) => rest) };
  }
  if (byteLen(out) < MAX_BYTES) return out;

  if (typeof out.markdown === 'string' && Buffer.byteLength(out.markdown, 'utf8') > 4096) {
    out = { ...out, markdown: sliceUtf8(out.markdown, 4096, MD_TRUNCATED_NOTE), truncated: true };
  }
  if (byteLen(out) < MAX_BYTES) return out;

  if (Array.isArray(out.rows)) {
    out = {
      ...out,
      rows: out.rows.map((r) => ({
        n: r.n,
        citation: sliceUtf8(r.citation ?? '', 512, '…'),
        verdict: r.verdict,
        flagged: r.flagged,
      })),
    };
  }
  while (byteLen(out) >= MAX_BYTES && Array.isArray(out.rows) && out.rows.length > 0) {
    out = { ...out, rows: out.rows.slice(0, Math.floor(out.rows.length / 2)), truncated: true };
  }
  if (byteLen(out) < MAX_BYTES) return out;

  if (typeof out.markdown === 'string') {
    const { markdown, ...rest } = out;
    out = { ...rest, truncated: true };
  }
  if (byteLen(out) >= MAX_BYTES && out.source && typeof out.source === 'object' && typeof out.source.title === 'string') {
    out = { ...out, source: { ...out.source, title: sliceUtf8(out.source.title, 256, '…') }, truncated: true };
  }
  return out;
}

/**
 * @param {{ kvs?: object }} opts
 *   kvs: an @forge/kvs-shaped object ({ set, get }). Defaults to a lazy `await import('@forge/kvs')` → `.kvs`.
 */
export function createStore({ kvs } = {}) {
  let cached = kvs ?? null;
  const resolveKvs = async () => {
    if (cached) return cached;
    const mod = await import('@forge/kvs');
    cached = mod.kvs ?? mod.default?.kvs ?? mod.default;
    return cached;
  };

  return {
    /** Persist the report under result:${product}:${id}; returns the stored value. */
    async saveResult(product, id, report, accountId) {
      const db = await resolveKvs();
      const p = sanitiseKeyPart(product);
      const i = sanitiseKeyPart(id);
      const value = trimToSize(report);
      await db.set(`result:${p}:${i}`, value);
      return value;
    },

    /** Read the stored report for a product/id, or null when nothing was saved. */
    async getResult(product, id) {
      const db = await resolveKvs();
      const raw = await db.get(`result:${sanitiseKeyPart(product)}:${sanitiseKeyPart(id)}`);
      if (raw == null) return null;
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    },
  };
}
