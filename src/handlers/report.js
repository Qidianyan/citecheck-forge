// Results → agent-facing JSON, Markdown, Confluence storage XHTML and Jira ADF.
// Pure renderers; the only core dependency is the taxonomy helper `enrich`.

import { enrich } from '../core/taxonomy.js';
import { cpSlice } from '../core/normalize.js';
import { safeUrl } from '../core/url.js';

export { safeUrl };

export const MAX_ROWS = 60;
export const MAX_EXCERPT_CP = 600;
export const MAX_SENTENCE_CP = 300;
export const MAX_CROSSREF_EXCERPT_CP = 300;
export const MAX_ADVISORIES = 3;
export const MAX_PAYLOAD_BYTES = 200 * 1024; // every action / resolver result must serialise under 200 KB

const ROW_FIELDS = ['n', 'citation', 'type', 'law', 'law_title', 'article', 'clause', 'verdict',
  'verdict_label', 'icon', 'flagged', 'hallucination_types', 'reason_en', 'quote_score', 'evidence',
  'original_excerpt', 'law_inferred_from_context', 'translation', 'sentence', 'advisories',
  'suggested_article', 'crossref'];

const VERIFIED = new Set(['EXISTS_CONSISTENT', 'EXISTS_UNQUOTED']);

function rowOf(r, n) {
  const e = enrich(r);
  const out = {};
  for (const f of ROW_FIELDS) {
    switch (f) {
      case 'n': out.n = n; break;
      case 'original_excerpt': out.original_excerpt = e.original_excerpt == null ? null : cpSlice(String(e.original_excerpt), 0, MAX_EXCERPT_CP); break;
      case 'sentence': out.sentence = e.sentence == null ? null : cpSlice(String(e.sentence), 0, MAX_SENTENCE_CP); break;
      // Content-check extras: English advisory notes + the article the statement actually matches.
      case 'advisories': out.advisories = Array.isArray(e.advisories)
        ? e.advisories.slice(0, MAX_ADVISORIES).map((a) => String(a?.message_en ?? a)).filter(Boolean) : []; break;
      case 'suggested_article': out.suggested_article = e.crossref?.kind === 'misattributed' ? (e.crossref.suggested_article ?? null) : null; break;
      case 'crossref': out.crossref = e.crossref
        ? { ...e.crossref, excerpt: e.crossref.excerpt == null ? null : cpSlice(String(e.crossref.excerpt), 0, MAX_CROSSREF_EXCERPT_CP) }
        : null; break;
      case 'hallucination_types': out.hallucination_types = e.hallucination_types || []; break;
      case 'flagged': out.flagged = Boolean(e.flagged); break;
      case 'law_inferred_from_context': out.law_inferred_from_context = Boolean(e.law_inferred_from_context); break;
      case 'translation': out.translation = Boolean(e.translation); break;
      default: out[f] = e[f] ?? null;
    }
  }
  return out;
}

function summarize(enriched) {
  const by_verdict = {};
  const by_h_type = {};
  let flagged = 0, verified = 0, unverifiable = 0;
  for (const r of enriched) {
    by_verdict[r.verdict] = (by_verdict[r.verdict] || 0) + 1;
    for (const h of r.hallucination_types || []) by_h_type[h] = (by_h_type[h] || 0) + 1;
    if (r.flagged) flagged++;
    if (VERIFIED.has(r.verdict)) verified++;
    if (r.verdict === 'UNVERIFIABLE') unverifiable++;
  }
  return { total: enriched.length, flagged, verified, unverifiable, by_verdict, by_h_type };
}

/**
 * Build the trimmed report object: enriched rows (≤60; flagged first when truncated) + summary.
 */
export function buildReport(results, { source = null, asOf = null, verifiedAt = null } = {}) {
  const enriched = (results || []).map((r, i) => rowOf(r, i + 1));
  const tooMany = enriched.length > MAX_ROWS;
  const ordered = tooMany
    ? [...enriched.filter((r) => r.flagged), ...enriched.filter((r) => !r.flagged)]
    : enriched;
  const rows = ordered.slice(0, MAX_ROWS);
  const report = { source, asOf, verifiedAt, summary: summarize(enriched), rows };
  if (tooMany) report.truncated = true;
  return report;
}

/** Render the report source (object or string) as a short readable label, never `[object Object]`. */
function sourceLabel(source) {
  if (source == null) return '';
  if (typeof source === 'string') return source;
  if (typeof source !== 'object') return String(source);
  if (source.type === 'confluence') return source.title || (source.id ? `Confluence page ${source.id}` : 'Confluence page');
  if (source.type === 'jira') return source.key || source.summary || 'Jira work item';
  if (source.type === 'text') return 'pasted text';
  return source.title || source.name || source.summary || 'pasted text';
}

const UTF8 = new TextEncoder();
const MAX_TEXT_FIELD_BYTES = 512;
const MAX_MARKDOWN_BYTES = 4096;
const MD_TRUNCATED_NOTE = '\n\n_(Markdown report truncated to stay under 200 KB payload limit)_';

/** Serialised size of a value in UTF-8 bytes (works in both Node.js and browsers). */
export function byteSize(v) {
  return UTF8.encode(JSON.stringify(v ?? null)).byteLength;
}

function trimTextBytes(str, maxBytes, suffix = '…') {
  const raw = String(str ?? '');
  if (UTF8.encode(raw).byteLength <= maxBytes) return raw;
  const suffixBytes = UTF8.encode(suffix).byteLength;
  const budget = Math.max(0, maxBytes - suffixBytes);
  const cps = Array.from(raw);
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (UTF8.encode(cps.slice(0, mid).join('')).byteLength <= budget) lo = mid;
    else hi = mid - 1;
  }
  return `${cps.slice(0, lo).join('')}${suffix}`;
}

function shrinkRow(r) {
  if (!r || typeof r !== 'object') return r;
  const { original_excerpt, sentence, evidence, crossref, ...rest } = r;
  return rest;
}

function capRowStrings(r) {
  if (!r || typeof r !== 'object') return r;
  const out = { ...r };
  if (typeof out.citation === 'string' && UTF8.encode(out.citation).byteLength > MAX_TEXT_FIELD_BYTES) {
    out.citation = trimTextBytes(out.citation, MAX_TEXT_FIELD_BYTES);
  }
  if (typeof out.reason_en === 'string' && UTF8.encode(out.reason_en).byteLength > MAX_TEXT_FIELD_BYTES) {
    out.reason_en = trimTextBytes(out.reason_en, MAX_TEXT_FIELD_BYTES);
  }
  if (typeof out.law_title === 'string' && UTF8.encode(out.law_title).byteLength > MAX_TEXT_FIELD_BYTES) {
    out.law_title = trimTextBytes(out.law_title, MAX_TEXT_FIELD_BYTES);
  }
  if (Array.isArray(out.advisories)) {
    out.advisories = out.advisories.slice(0, MAX_ADVISORIES).map((a) => trimTextBytes(a, 256));
  }
  return out;
}

function capCitationItem(c) {
  if (!c || typeof c !== 'object') return c;
  const out = { ...c };
  if (typeof out.citation === 'string' && UTF8.encode(out.citation).byteLength > MAX_TEXT_FIELD_BYTES) {
    out.citation = trimTextBytes(out.citation, MAX_TEXT_FIELD_BYTES);
  }
  if (typeof out.quote === 'string' && UTF8.encode(out.quote).byteLength > MAX_TEXT_FIELD_BYTES) {
    out.quote = trimTextBytes(out.quote, MAX_TEXT_FIELD_BYTES);
  }
  if (typeof out.law_hint === 'string' && UTF8.encode(out.law_hint).byteLength > 256) {
    out.law_hint = trimTextBytes(out.law_hint, 256);
  }
  return out;
}

function shrinkArrayToFit(out, key, { minLen = 0, initialCap = null } = {}) {
  if (!Array.isArray(out?.[key])) return out;
  let next = out;
  if (initialCap != null && next[key].length > initialCap) {
    next = { ...next, [key]: next[key].slice(0, initialCap), truncated: true };
  }
  while (byteSize(next) >= MAX_PAYLOAD_BYTES && next[key].length > minLen) {
    const keep = Math.max(minLen, Math.floor(next[key].length / 2));
    if (keep === next[key].length) break;
    next = { ...next, [key]: next[key].slice(0, keep), truncated: true };
  }
  return next;
}

/** Belt-and-braces size guard: trim heaviest fields/lists iteratively until strictly under the 200 KB cap. */
export function fitPayload(x) {
  if (byteSize(x) < MAX_PAYLOAD_BYTES) return x;
  let out = x && typeof x === 'object' ? { ...x } : x;
  if (!out || typeof out !== 'object') return out;

  if (Array.isArray(out.rows)) out = { ...out, rows: out.rows.map(shrinkRow) };
  if (Array.isArray(out.results)) out = { ...out, results: out.results.map(shrinkRow) };
  if (byteSize(out) < MAX_PAYLOAD_BYTES) return out;

  if (typeof out.input === 'string' && UTF8.encode(out.input).byteLength > MAX_TEXT_FIELD_BYTES) {
    out = { ...out, input: trimTextBytes(out.input, MAX_TEXT_FIELD_BYTES), truncated: true };
  }
  if (typeof out.query === 'string' && UTF8.encode(out.query).byteLength > MAX_TEXT_FIELD_BYTES) {
    out = { ...out, query: trimTextBytes(out.query, MAX_TEXT_FIELD_BYTES), truncated: true };
  }
  if (typeof out.markdown === 'string' && UTF8.encode(out.markdown).byteLength > MAX_MARKDOWN_BYTES) {
    out = { ...out, markdown: trimTextBytes(out.markdown, MAX_MARKDOWN_BYTES, MD_TRUNCATED_NOTE), truncated: true };
  }
  if (byteSize(out) < MAX_PAYLOAD_BYTES) return out;

  if (Array.isArray(out.rows)) {
    out = { ...out, rows: out.rows.map(capRowStrings), truncated: true };
  }
  if (Array.isArray(out.results)) {
    out = { ...out, results: out.results.map(capRowStrings), truncated: true };
  }
  if (Array.isArray(out.citations)) {
    out = { ...out, total: out.total ?? out.citations.length, citations: out.citations.map(capCitationItem), truncated: true };
  }
  if (Array.isArray(out.policies)) {
    out = {
      ...out,
      policies: out.policies.map(({ matching_clauses, clause_ids, title, ...rest }) => ({
        ...rest,
        ...(title !== undefined ? { title: title == null ? null : trimTextBytes(title, 256) } : {}),
      })),
      truncated: true,
    };
  }
  if (byteSize(out) < MAX_PAYLOAD_BYTES) return out;

  out = shrinkArrayToFit(out, 'rows', { minLen: 0, initialCap: Math.floor(MAX_ROWS / 2) });
  out = shrinkArrayToFit(out, 'results', { minLen: 0, initialCap: Math.floor(MAX_ROWS / 2) });
  out = shrinkArrayToFit(out, 'citations', { minLen: 0, initialCap: 150 });
  out = shrinkArrayToFit(out, 'policies', { minLen: 0 });
  out = shrinkArrayToFit(out, 'sources', { minLen: 0 });
  if (byteSize(out) < MAX_PAYLOAD_BYTES) return out;

  if (typeof out.markdown === 'string') {
    out = { ...out, markdown: MD_TRUNCATED_NOTE.trim(), truncated: true };
  }
  if (byteSize(out) >= MAX_PAYLOAD_BYTES && out.source && typeof out.source === 'object' && typeof out.source.title === 'string') {
    out = { ...out, source: { ...out.source, title: trimTextBytes(out.source.title, 256) }, truncated: true };
  }
  return out;
}

/** One-line human summary shared by all renderers. */
export function summaryLine(report) {
  const s = report?.summary ?? {};
  let line = `CiteCheck citation report — ${s.total ?? 0} citation(s): ${s.flagged ?? 0} flagged, ${s.verified ?? 0} verified, ${s.unverifiable ?? 0} unverifiable.`;
  const src = sourceLabel(report?.source);
  if (src) line += ` Source: ${src}.`;
  if (report?.asOf) line += ` As of ${report.asOf}.`;
  if (report?.verifiedAt) line += ` Verified at ${report.verifiedAt}.`;
  return line;
}

const lawCell = (r) => r.law_title || r.law || r.law_hint || '—';

/**
 * Verdict → status label used in posted content (no emoji): Confluence status macro colour,
 * Jira ADF status colour, and the plain-text label used in Markdown.
 */
export function statusOf(r) {
  switch (r?.verdict) {
    case 'CONTENT_MISMATCH':
    case 'ARTICLE_NOT_FOUND': return { title: 'FLAGGED', colour: 'Red', adf: 'red' };
    case 'NOT_IN_FORCE': return { title: 'NOT IN FORCE', colour: 'Yellow', adf: 'yellow' };
    case 'EXISTS_CONSISTENT': return { title: 'VERIFIED', colour: 'Green', adf: 'green' };
    case 'EXISTS_UNQUOTED': return { title: 'EXISTS', colour: 'Grey', adf: 'neutral' };
    default: return { title: 'UNVERIFIABLE', colour: 'Grey', adf: 'neutral' };
  }
}

/** Verdict label shown next to the status (misattribution is spelled out). */
const verdictText = (r) => (r?.suggested_article ? `Misattributed: did you mean article ${r.suggested_article}?` : (r?.verdict_label ?? ''));
const plainVerdict = (r) => {
  const t = verdictText(r);
  const st = statusOf(r).title;
  return t && t.toUpperCase() !== st ? `${st}: ${t}` : st;
};
/** Plain-text verdict for places that cannot carry a status macro (exported for the share renderers). */
export { plainVerdict };

/** "Why" cell: the English reason plus any content-check advisories as "Note: …" lines. */
function whyCell(r) {
  const parts = [r.reason_en ?? ''];
  for (const a of r.advisories || []) parts.push(`Note: ${a}`);
  return parts.filter(Boolean).join(' ');
}

/** "Type" column: hallucination types (H1, H4, H7, …) or an em dash when the citation passed. */
const typeCell = (r) => (Array.isArray(r.hallucination_types) && r.hallucination_types.length
  ? r.hallucination_types.join(', ') : '—');

/** Report → Markdown: summary line + `| # | Citation | Law | Verdict | Type | Why | Source |` table. */
export function toMarkdown(report) {
  const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/gu, ' ');
  const lines = [
    summaryLine(report),
    '',
    '| # | Citation | Law | Verdict | Type | Why | Source |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of report.rows || []) {
    const href = safeUrl(r.evidence);
    lines.push(`| ${[
      r.n, esc(r.citation), esc(lawCell(r)), `**${statusOf(r).title}**${verdictText(r) && verdictText(r).toUpperCase() !== statusOf(r).title ? ` ${esc(verdictText(r))}` : ''}`, esc(typeCell(r)), esc(whyCell(r)),
      href ? `[official text](${href})` : '—',
    ].join(' | ')} |`);
  }
  if (report.truncated) lines.push('', `_(first ${MAX_ROWS} rows; flagged citations listed first)_`);
  return lines.join('\n');
}

const escHtml = (v) => String(v ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** Confluence status macro for one row (colour/title come from a fixed map, never from user input). */
export function statusMacro(r) {
  const st = statusOf(r);
  return `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${st.colour}</ac:parameter><ac:parameter ac:name="title">${st.title}</ac:parameter></ac:structured-macro>`;
}

/** Report → Confluence storage-format XHTML (h3, summary paragraph, table; all dynamic text escaped). */
export function toConfluenceStorage(report) {
  const rows = (report.rows || []).map((r) => {
    const href = safeUrl(r.evidence);
    return `<tr><td>${r.n}</td><td>${escHtml(r.citation)}</td>`
      + `<td>${escHtml(lawCell(r))}</td><td>${statusMacro(r)}${verdictText(r) && verdictText(r).toUpperCase() !== statusOf(r).title ? ` ${escHtml(verdictText(r))}` : ''}</td><td>${escHtml(typeCell(r))}</td>`
      + `<td>${escHtml(whyCell(r))}</td>`
      + `<td>${href ? `<a href="${escHtml(href)}">official text</a>` : '—'}</td></tr>`;
  });
  return [
    '<h3>CiteCheck citation report</h3>',
    `<p>${escHtml(summaryLine(report))}</p>`,
    '<table><thead>',
    '<tr><th>#</th><th>Citation</th><th>Law</th><th>Verdict</th><th>Type</th><th>Why</th><th>Source</th></tr>',
    '</thead><tbody>',
    ...rows,
    '</tbody></table>',
  ].join('\n');
}

/** Report → Jira ADF document (version 1): heading, summary paragraph, table with link marks. */
export function toJiraAdf(report) {
  const text = (t) => ({ type: 'text', text: String(t ?? '') });
  const para = (t) => ({ type: 'paragraph', content: [text(t)] });
  const linkText = (url, label = 'official text') => ({
    type: 'text', text: label, marks: [{ type: 'link', attrs: { href: url } }],
  });
  const statusNode = (r) => ({ type: 'status', attrs: { text: statusOf(r).title, color: statusOf(r).adf, localId: `cc-${r.n}` } });
  const headerCells = ['#', 'Citation', 'Law', 'Verdict', 'Type', 'Why', 'Source']
    .map((h) => ({ type: 'tableHeader', content: [para(h)] }));
  const cellsOf = (r) => {
    const href = safeUrl(r.evidence);
    return [
      { type: 'tableCell', content: [para(String(r.n))] },
      { type: 'tableCell', content: [para(r.citation ?? '')] },
      { type: 'tableCell', content: [para(lawCell(r))] },
      { type: 'tableCell', content: [{ type: 'paragraph', content: [statusNode(r), ...(verdictText(r) && verdictText(r).toUpperCase() !== statusOf(r).title ? [text(` ${verdictText(r)}`)] : [])] }] },
      { type: 'tableCell', content: [para(typeCell(r))] },
      { type: 'tableCell', content: [para(whyCell(r))] },
      href
        ? { type: 'tableCell', content: [{ type: 'paragraph', content: [linkText(href)] }] }
        : { type: 'tableCell', content: [para('—')] },
    ];
  };
  return {
    type: 'doc',
    version: 1,
    content: [
      { type: 'heading', attrs: { level: 3 }, content: [text('CiteCheck citation report')] },
      para(summaryLine(report)),
      {
        type: 'table',
        content: [
          { type: 'tableRow', content: headerCells },
          ...(report.rows || []).map((r) => ({ type: 'tableRow', content: cellsOf(r) })),
        ],
      },
    ],
  };
}

/** Label to apply after posting: flagged → citecheck-flagged, else citecheck-verified; no citations → null. */
export function labelFor(report) {
  const total = report?.summary?.total ?? 0;
  if (total === 0) return null;
  return (report.summary.flagged ?? 0) > 0 ? 'citecheck-flagged' : 'citecheck-verified';
}
