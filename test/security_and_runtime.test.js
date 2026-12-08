// Adversarial security, Forge runtime contract, protocol boundary, and deterministic edge-case tests.
// Designed to verify every invariant checked in a zero-context blind audit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAtlassianClient } from '../src/handlers/atlassian.js';
import { createStore } from '../src/handlers/store.js';
import { createActions } from '../src/handlers/actions.js';
import { createShareActions } from '../src/share/shareActions.js';
import { createRovoShareActions } from '../src/share/rovo.js';
import { toReportPageStorage, toForwardStorage, toForwardAdf } from '../src/share/render.js';
import { createUiResolverHandlers } from '../src/resolverDefs.js';
import { createAuditStore } from '../src/audit/auditStore.js';
import { createAuditResolvers } from '../src/audit/resolvers.js';
import { createOrgSourceStore } from '../src/orgsources/store.js';
import { createOrgSourceAdmin } from '../src/orgsources/admin.js';
import { createEventHandlers } from '../src/triggers/events.js';
import {
  buildReport, toMarkdown, toConfluenceStorage, toJiraAdf,
  fitPayload, byteSize, safeUrl, MAX_PAYLOAD_BYTES,
} from '../src/handlers/report.js';
import { compareNumbers, verify, enrich } from '../src/core/index.js';
import { isStale, safeUrl as uiSafeUrl } from '../src/frontend/panelModel.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = () => new Date('2026-12-01T12:00:00.000Z');
const route = (s, ...v) => s.reduce((a, p, i) => a + p + (i < v.length ? encodeURIComponent(String(v[i])) : ''), '');

// ── 1. IDOR cache exfiltration defense ───────────────────────────────────

test('security/IDOR: exportReport and getShareLink refuse cached reports when signed-in user lacks read access (403)', async () => {
  const kvsMap = new Map();
  const store = createStore({
    kvs: {
      async set(k, v) { kvsMap.set(k, JSON.parse(JSON.stringify(v))); },
      async get(k) { return kvsMap.has(k) ? kvsMap.get(k) : null; },
    },
  });
  // Authorized user A verifies a restricted Confluence page and Jira issue, populating shared app KVS.
  const authorizedClient = {
    async getConfluencePage(id) {
      return {
        id, title: 'Confidential M&A Acquisition Memo', version: 4, spaceId: '900',
        url: '/wiki/spaces/MA/pages/999',
        text: 'GDPR Article 105 imposes secret acquisition penalties.',
      };
    },
    async getJiraIssue(key) {
      return {
        key, summary: 'Restricted Board Matter', url: '/browse/SEC-7',
        text: 'FRCP Rule 99 mandates secret sanctions.',
      };
    },
  };
  const actionsA = createActions({ client: authorizedClient, store, now: NOW });
  await actionsA.verifyContent({ contentId: '999' }, { accountId: 'vp-legal' });
  await actionsA.verifyContent({ issueKey: 'SEC-7' }, { accountId: 'vp-legal' });
  assert.ok(await store.getResult('confluence', '999'));
  assert.ok(await store.getResult('jira', 'SEC-7'));

  // Unauthorized user B attempts to export or get share link for those IDs via Rovo / resolver.
  const err403 = Object.assign(new Error('Atlassian API request failed: HTTP 403 Forbidden'), { status: 403 });
  const unauthorizedClient = {
    async getConfluencePage() { throw err403; },
    async getConfluencePageMeta() { throw err403; },
    async getJiraLabels() { throw err403; },
    async getJiraIssue() { throw err403; },
  };
  const auditRecords = [];
  const shareB = createShareActions({
    client: unauthorizedClient,
    store,
    now: NOW,
    audit: { async record(r) { auditRecords.push(r); } },
  });

  const exConf = await shareB.exportReport({ contentId: '999' }, { accountId: 'intern-b' });
  assert.equal(exConf.error, 'API_ERROR');
  assert.equal(exConf.status, 403);
  assert.equal(exConf.markdown, undefined);

  const linkConf = await shareB.getShareLink({ contentId: '999' }, { accountId: 'intern-b' });
  assert.equal(linkConf.error, 'API_ERROR');
  assert.equal(linkConf.status, 403);
  assert.equal(linkConf.url, undefined);

  const exJira = await shareB.exportReport({ issueKey: 'SEC-7' }, { accountId: 'intern-b' });
  assert.equal(exJira.error, 'API_ERROR');
  assert.equal(exJira.status, 403);
  assert.equal(exJira.markdown, undefined);

  assert.equal(auditRecords.length, 0, 'denied IDOR attempts must never produce export audit entries');
});

// ── 2. Forge asUser() vs asApp() principal isolation ─────────────────────

test('runtime/auth: mode=user strictly calls asUser(), mode=app strictly calls asApp() for triggers/consumers', async () => {
  const principals = [];
  const api = {
    route,
    asUser: () => ({
      requestConfluence: async (u) => { principals.push(['asUser:confluence', u]); return { ok: true, status: 200, json: async () => ({ id: '1', version: { number: 2 }, body: { storage: { value: '' } } }) }; },
      requestJira: async (u) => { principals.push(['asUser:jira', u]); return { ok: true, status: 200, json: async () => ({ key: 'L-1', fields: { labels: [] } }) }; },
    }),
    asApp: () => ({
      requestConfluence: async (u) => { principals.push(['asApp:confluence', u]); return { ok: true, status: 200, json: async () => ({ id: '1', version: { number: 2 }, results: [], body: { storage: { value: '' } } }) }; },
      requestJira: async (u) => { principals.push(['asApp:jira', u]); return { ok: true, status: 200, json: async () => ({ key: 'L-1', fields: { labels: [] } }) }; },
    }),
  };

  const userClient = createAtlassianClient({ api, mode: 'user' });
  const appClient = createAtlassianClient({ api, mode: 'app' });

  await userClient.getConfluencePage('1');
  await userClient.getJiraLabels('L-1');
  await appClient.getConfluenceLabels('1');
  await appClient.getJiraIssue('L-1');

  assert.deepEqual(principals.map((p) => p[0]), [
    'asUser:confluence', 'asUser:jira', 'asApp:confluence', 'asApp:jira',
  ]);

  // Verify src/index.js instantiates separate userClient (mode: 'user') and appClient (mode: 'app').
  const indexSrc = fs.readFileSync(path.join(ROOT, 'src/index.js'), 'utf8');
  assert.match(indexSrc, /createAtlassianClient\(\{\s*mode:\s*'user'\s*\}\)/);
  assert.match(indexSrc, /createAtlassianClient\(\{\s*mode:\s*'app'\s*\}\)/);
});

// ── 3. Real @forge/kvs 2.1.2 Custom Entity Query contract ────────────────

test('runtime/kvs: auditStore unwraps real @forge/kvs { key, value } items, uses nextCursor, and never calls .cursor(null)', async () => {
  const rows = new Map();
  const realShapeKvs = {
    entity(name) {
      assert.equal(name, 'audit');
      return {
        async set(key, value) { rows.set(key, JSON.parse(JSON.stringify(value))); },
        query() {
          const state = { limit: 100, cursor: undefined, sort: 'ASC' };
          const qb = {
            index(idx) { assert.equal(idx, 'by-time'); return qb; },
            sort(dir) { state.sort = dir; return qb; },
            limit(n) { state.limit = n; return qb; },
            cursor(c) {
              assert.equal(typeof c, 'string', 'real @forge/kvs rejects null/non-string cursor');
              assert.ok(c.length > 0, 'cursor must be non-empty string');
              state.cursor = c;
              return qb;
            },
            async getMany() {
              const all = [...rows.entries()]
                .sort((a, b) => String(b[1].verifiedAt).localeCompare(String(a[1].verifiedAt)))
                .map(([key, value]) => ({ key, value }));
              const off = state.cursor ? Number(state.cursor) : 0;
              const slice = all.slice(off, off + state.limit);
              const nextCursor = off + state.limit < all.length ? String(off + state.limit) : undefined;
              return { results: slice, nextCursor };
            },
          };
          return qb;
        },
      };
    },
  };

  const audit = createAuditStore({ kvs: realShapeKvs, now: NOW });
  for (let i = 1; i <= 5; i++) {
    await audit.record({
      product: 'confluence', id: `p${i}`, accountId: `acct-${i}`,
      verifiedAt: `2026-12-01T0${i}:00:00.000Z`,
      summary: { total: i, flagged: 1, verified: i - 1, unverifiable: 0 },
      trigger: 'rovo',
    });
  }

  const p1 = await audit.list({ limit: 2 });
  assert.deepEqual(p1.results.map((r) => r.id), ['p5', 'p4']);
  assert.equal(p1.cursor, '2');

  const p2 = await audit.list({ limit: 2, cursor: p1.cursor });
  assert.deepEqual(p2.results.map((r) => r.id), ['p3', 'p2']);
  assert.equal(p2.cursor, '4');

  const { auditCsv } = createAuditResolvers({ audit, now: NOW });
  const exported = await auditCsv({ payload: { max: 10 } });
  const lines = exported.csv.trim().split('\r\n');
  assert.equal(lines.length, 6, 'header + 5 unwrapped rows');
  assert.match(lines[1], /^2026-12-01T05:00:00\.000Z,confluence,p5,acct-5,rovo,5,1,4,0$/);
});

// ── 4. End-to-end version tracking & stale-after-edit detection ──────────

test('runtime/stale: verifyContent stamps Confluence page version; isStale + event dedup work end-to-end', async () => {
  let saved = null;
  const store = {
    async saveResult(p, id, report) { saved = JSON.parse(JSON.stringify(report)); return saved; },
    async getResult() { return saved; },
  };
  const audited = [];
  const audit = { async record(r) { audited.push(r); return r; } };
  const client = {
    async getConfluencePage(id) {
      return { id, title: 'GDPR Policy', version: 4, spaceId: '1', url: '/wiki/pages/42', text: 'GDPR Article 105.' };
    },
    async postConfluenceFooterComment() {},
    async addConfluenceLabels() {},
    async getConfluenceLabels() { return ['legal-review']; },
    async getJiraIssue(key) { return { key, summary: 'S', url: `/browse/${key}`, text: 'FRCP Rule 99.' }; },
    async postJiraComment() {},
    async addJiraLabels() {},
  };
  const acts = createActions({ client, store, audit, now: NOW });
  const rep = await acts.verifyContent({ contentId: '42' }, { accountId: 'u-1' });
  assert.equal(rep.version, 4);
  assert.equal(rep.source.version, 4);
  assert.equal(isStale(saved, { now: NOW(), currentVersion: 4 }), false);
  assert.equal(isStale(saved, { now: NOW(), currentVersion: 5 }), true);

  // Trigger dedup skips v4 and queues v5 once outside 60s debounce.
  const later = () => new Date(NOW().getTime() + 120_000);
  const pushed = [];
  const ev = createEventHandlers({ actions: acts, store, client, audit, now: later, queue: { async push(items) { pushed.push(...items); } } });
  assert.deepEqual(await ev.onConfluenceUpdated({ content: { id: '42', version: { number: 4 } } }), { queued: false, reason: 'duplicate-version' });
  assert.deepEqual(await ev.onConfluenceUpdated({ content: { id: '42', version: { number: 5 } } }), { queued: true, reason: 'legal-review-label' });

  // postConfluenceReport & postJiraReport also write compliance audit records.
  await acts.postConfluenceReport({ contentId: '42' }, { accountId: 'u-1' });
  await acts.postJiraReport({ issueKey: 'LEGAL-9' }, { accountId: 'u-1' });
  assert.deepEqual(audited.map((a) => [a.product, a.trigger]), [
    ['confluence', 'rovo'],
    ['confluence', 'rovo:post'],
    ['jira', 'rovo:post'],
  ]);
});

// ── 5. Input hardening, XSS/URI protocol defense & 200 KB payload cap ────

test('security/input: verifyCitation guards empty input; renderers block javascript: URIs; fitPayload bounds markdown & policies', async () => {
  const acts = createActions({ now: NOW });
  assert.equal((await acts.verifyCitation({})).error, 'NOT_A_CITATION');
  assert.equal((await acts.verifyCitation({ citation: '   ' })).error, 'NOT_A_CITATION');

  assert.equal(safeUrl('javascript:alert(1)'), null);
  assert.equal(safeUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeUrl('https://eur-lex.europa.eu/eli/reg/2016/679/oj'), 'https://eur-lex.europa.eu/eli/reg/2016/679/oj');
  assert.equal(safeUrl('/wiki/spaces/LEGAL/pages/201'), '/wiki/spaces/LEGAL/pages/201');

  const hostileReport = buildReport([{
    citation: 'POL-1 §1', type: 'org', law: 'POL-1', law_title: 'Bad', article: '1',
    verdict: 'ARTICLE_NOT_FOUND', hallucination_types: ['H1'], reason_en: 'Missing.',
    evidence: 'javascript:alert(document.domain)',
  }], { asOf: '2026-12-01' });

  assert.ok(!toMarkdown(hostileReport).includes('javascript:'));
  assert.ok(!toConfluenceStorage(hostileReport).includes('javascript:'));
  assert.ok(!JSON.stringify(toJiraAdf(hostileReport)).includes('javascript:'));

  // fitPayload enforces < 200 KB even when markdown or policies list is huge.
  const hugeMd = fitPayload({ rows: [], markdown: 'A'.repeat(300 * 1024) });
  assert.ok(byteSize(hugeMd) < MAX_PAYLOAD_BYTES);
  assert.equal(hugeMd.truncated, true);

  const hugePolicies = fitPayload({
    policies: Array.from({ length: 80 }, (_, i) => ({
      sourceKey: `POL-${i}`, title: 'T'.repeat(2000),
      matching_clauses: [{ id: '1', excerpt: 'X'.repeat(3000) }],
      clause_ids: ['1', '2'],
    })),
  });
  assert.ok(byteSize(hugePolicies) < MAX_PAYLOAD_BYTES);
  assert.equal(hugePolicies.truncated, true);
});

test('security/admin: orgAdmin rejects non-numeric pageId and records registeredBy from Forge context', async () => {
  const map = new Map();
  const kvs = {
    entity: () => ({
      set: async (k, v) => map.set(k, JSON.parse(JSON.stringify(v))),
      get: async (k) => (map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : null),
      delete: async (k) => map.delete(k),
      query: () => ({ index: () => ({ getMany: async () => ({ results: [...map.entries()].map(([key, value]) => ({ key, value })), nextCursor: null }) }) }),
    }),
  };
  const store = createOrgSourceStore({ kvs });
  const admin = createOrgSourceAdmin({
    store,
    client: { async getConfluencePage(id) { return { id, title: 'Policy', status: 'current', version: 1, url: `/wiki/pages/${id}`, text: '§ 1 Rule\nBody.' }; } },
    now: NOW,
  });

  for (const badId of ['', 'abc', '../99', '123;drop']) {
    await assert.rejects(() => admin.registerPage({ pageId: badId, sourceKey: 'POL-1' }), /pageId/i);
  }
  await admin.registerPage({ pageId: '501', sourceKey: 'POL-1' }, { accountId: 'admin-acct-42' });
  assert.equal((await store.get('POL-1')).registeredBy, 'admin-acct-42');
});

// ── 6. Crash-safe orgsource chunk updates ────────────────────────────────

test('reliability/store: orgSourceStore writes new head before deleting obsolete chunks', async () => {
  const ops = [];
  const map = new Map();
  const kvs = {
    entity: () => ({
      set: async (k, v) => { ops.push(['set', k]); map.set(k, JSON.parse(JSON.stringify(v))); },
      get: async (k) => (map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : null),
      delete: async (k) => { ops.push(['delete', k]); map.delete(k); },
      query: () => ({ index: () => ({ getMany: async () => ({ results: [...map.entries()].map(([key, value]) => ({ key, value })), nextCursor: null }) }) }),
    }),
  };
  const store = createOrgSourceStore({ kvs });
  await store.register({
    sourceKey: 'BIG-1', title: 'Big', pageId: '1', clauses: [
      { id: '1', text: 'a'.repeat(200 * 1024) },
      { id: '2', text: 'b'.repeat(200 * 1024) },
    ],
  });
  ops.length = 0;
  // Shrink to a small inline source: head must be updated BEFORE chunk #1/#2 deletions.
  await store.register({ sourceKey: 'BIG-1', title: 'Small', pageId: '1', clauses: [{ id: '1', text: 'tiny' }] });
  const setHeadIdx = ops.findIndex(([op, k]) => op === 'set' && k === 'src:BIG-1');
  const firstDelIdx = ops.findIndex(([op]) => op === 'delete');
  assert.ok(setHeadIdx >= 0 && firstDelIdx > setHeadIdx, `expected set head before delete, got ${JSON.stringify(ops)}`);
});

// ── 7. Canonical hour ↔ day duration H7 checks (GDPR Art. 33) ────────────

test('engine/H7: GDPR Article 33 catches 7 days (168h) vs 72 hours and accepts exact 3 days (72h)', () => {
  const mismatch = compareNumbers('Notify within 7 days of breach discovery.', 'not later than 72 hours after having become aware');
  assert.equal(mismatch.matched, 0);
  assert.deepEqual(mismatch.mismatches, [{ unit: 'hour', claimed: 168, official: [72] }]);

  const exact = compareNumbers('Notify within 3 days of breach discovery.', 'not later than 72 hours after having become aware');
  assert.deepEqual(exact, { mismatches: [], matched: 1 });

  const [advRow] = verify('Under GDPR Article 33, breach notification must be filed within 7 days of discovery.', { asOf: '2026-12-01', crossref: true });
  assert.equal(advRow.verdict, 'EXISTS_UNQUOTED');
  assert.ok(advRow.advisories.some((a) => a.message_en.includes('168') && a.message_en.includes('72')));

  const [flagRow] = verify('Under GDPR Article 33, breach notification must be filed within 7 days of discovery.', {
    asOf: '2026-12-01', crossref: true, crossrefOptions: { numbers: 'flag' },
  });
  assert.equal(flagRow.verdict, 'CONTENT_MISMATCH');
  assert.deepEqual(enrich(flagRow).hallucination_types, ['H7']);
});

// ── 8. Forge manifest & protocol invariants ──────────────────────────────

test('protocol/manifest: zero egress, read-only MCP tools, SKILL.md parity (<=55 char name), all handlers exported', async () => {
  const yml = fs.readFileSync(path.join(ROOT, 'manifest.yml'), 'utf8');
  assert.ok(!/external:\s*\n\s*fetch:/m.test(yml), 'Forge app must declare zero external fetch egress');
  assert.ok(!/placeholder until/i.test(yml), 'manifest.yml must not carry stale placeholder comments');

  // Verify every handler: index.<fn> in manifest.yml is actually exported by src/index.js.
  const indexSrc = fs.readFileSync(path.join(ROOT, 'src/index.js'), 'utf8');
  for (const m of yml.matchAll(/handler:\s*index\.([A-Za-z0-9_]+)/g)) {
    const fn = m[1];
    assert.ok(
      new RegExp(`export\\s+(?:const|async\\s+function|function|\\{[^}]*as\\s+${fn}\\b)`).test(indexSrc)
        || indexSrc.includes(`export const ${fn}`),
      `src/index.js must export manifest handler ${fn}`,
    );
  }

  // Verify SKILL.md skill name <= 55 chars (Forge Jan-2027 namespace cap) and allowed-tools parity.
  const skillMd = fs.readFileSync(path.join(ROOT, 'skills/citation-audit/SKILL.md'), 'utf8');
  const skillName = /^name:\s*(.+)$/m.exec(skillMd)?.[1]?.trim() ?? '';
  assert.ok(skillName.length > 0 && skillName.length <= 55, `rovo:skill name must be <= 55 chars, got "${skillName}"`);
  const allowedTools = (/^allowed-tools:\s*(.+)$/m.exec(skillMd)?.[1]?.trim() ?? '').split(/\s+/).sort();
  const skillBlock = /rovo:skill:[\s\S]*?(?=\n {2}rovo:mcp:)/u.exec(yml)?.[0] ?? '';
  const depTools = [...skillBlock.matchAll(/^\s{10}-\s+([a-z0-9-]+)$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(allowedTools, depTools, 'SKILL.md allowed-tools must match manifest.yml dependencies.tools');

  // Verify every rovo:mcp tool is strictly a read-only GET action (never exposes mutating CREATE actions).
  const mcpBlock = /rovo:mcp:[\s\S]*?(?=\n {2}action:)/u.exec(yml)?.[0] ?? '';
  const mcpTools = [...mcpBlock.matchAll(/^\s{8}-\s+([a-z0-9-]+)$/gm)].map((m) => m[1]);
  assert.ok(mcpTools.length >= 4, 'rovo:mcp should expose at least 4 verification/discovery tools');
  for (const t of mcpTools) {
    const actionBlock = new RegExp(`- key: ${t}[\\s\\S]*?actionVerb:\\s*(GET|CREATE|UPDATE|DELETE)`).exec(yml);
    assert.equal(actionBlock?.[1], 'GET', `MCP tool ${t} must be read-only GET`);
  }

  // Verify Admin UI panels unwrap { error } responses rather than treating failures as success.
  for (const f of ['OrgSourcesPanel.jsx', 'AuditPanel.jsx']) {
    const src = fs.readFileSync(path.join(ROOT, 'src/frontend', f), 'utf8');
    assert.match(src, /out\.error/, `${f} must inspect resolver { error } objects`);
    assert.ok(!/space=["'](?:small|medium|large)["']/.test(src), `${f} must use valid ADS space.* tokens`);
  }
});

// ── 9. R1 Blind-Audit Red-Team Regression Suite (C1–C5 + Minor #1–#3) ────

function parseManifestEntitySchemas(yml) {
  const entitiesBlock = /storage:\s*\n\s+entities:\s*\n([\s\S]*?)(?=\nmodules:)/u.exec(yml)?.[1] ?? '';
  const schemas = {};
  let curEntity = null;
  let inAttrs = false;
  let curAttr = null;
  for (const line of entitiesBlock.split('\n')) {
    const mEnt = /^ {6}-\s*name:\s*([a-z0-9:._-]+)\s*$/u.exec(line);
    if (mEnt) { curEntity = mEnt[1]; schemas[curEntity] = {}; inAttrs = false; curAttr = null; continue; }
    if (!curEntity) continue;
    if (/^ {8}attributes:\s*$/u.test(line)) { inAttrs = true; continue; }
    if (/^ {8}indexes:\s*$/u.test(line)) { inAttrs = false; curAttr = null; continue; }
    if (!inAttrs) continue;
    const mAttr = /^ {10}([a-zA-Z][a-zA-Z0-9_]*):\s*$/u.exec(line);
    if (mAttr) { curAttr = mAttr[1]; continue; }
    const mType = /^ {12}type:\s*(string|boolean|float|integer|any)\s*$/u.exec(line);
    if (mType && curAttr) schemas[curEntity][curAttr] = mType[1];
  }
  return schemas;
}

function createStrictManifestEntityKvs(manifestPath) {
  const schemas = parseManifestEntitySchemas(fs.readFileSync(manifestPath, 'utf8'));
  const tables = new Map();
  const tableOf = (name) => {
    if (!schemas[name]) throw new Error(`Entity "${name}" is not declared in manifest.yml`);
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const checkAttrType = (entityName, attr, val, expectedType) => {
    if (val === null || val === undefined) throw new Error(`Null/undefined rejected for ${entityName}.${attr}`);
    if (expectedType === 'string') {
      assert.equal(typeof val, 'string', `${entityName}.${attr} must be string`);
      assert.ok(val.trim().length > 0, `${entityName}.${attr} must be non-empty string`);
    } else if (expectedType === 'integer') {
      assert.ok(Number.isInteger(val), `${entityName}.${attr} must be integer`);
    } else if (expectedType === 'float') {
      assert.ok(typeof val === 'number' && Number.isFinite(val), `${entityName}.${attr} must be float`);
    } else if (expectedType === 'boolean') {
      assert.equal(typeof val, 'boolean', `${entityName}.${attr} must be boolean`);
    }
  };
  return {
    schemas,
    entity(name) {
      const schema = schemas[name];
      const map = tableOf(name);
      return {
        async set(key, value) {
          assert.ok(value && typeof value === 'object' && !Array.isArray(value));
          for (const [k, v] of Object.entries(value)) {
            if (!(k in schema)) throw new Error(`ForgeUndeclaredAttributeError: ${name}.${k} missing in manifest.yml`);
            checkAttrType(name, k, v, schema[k]);
          }
          assert.ok(Buffer.byteLength(JSON.stringify(value), 'utf8') <= 240 * 1024, 'Forge 240 KiB item cap');
          map.set(key, JSON.parse(JSON.stringify(value)));
        },
        async get(key) { return map.has(key) ? JSON.parse(JSON.stringify(map.get(key))) : null; },
        async delete(key) { return map.delete(key); },
        query() {
          return {
            index() {
              const state = { limit: 10, cursor: null, sort: 'ASC' };
              const qb = {
                sort(dir) { state.sort = dir; return qb; },
                limit(n) {
                  if (!Number.isInteger(n) || n < 1 || n > 100) {
                    throw new Error(`ForgeEntityLimitError: limit(${n}) exceeds Forge range 1..100`);
                  }
                  state.limit = n;
                  return qb;
                },
                cursor(c) {
                  assert.equal(typeof c, 'string', 'cursor must be string');
                  assert.ok(c.length > 0, 'cursor must be non-empty');
                  state.cursor = c;
                  return qb;
                },
                async getMany() {
                  const entries = [...map.entries()].map(([key, value]) => ({ key, value }));
                  if (name === 'audit' && state.sort === 'DESC') {
                    entries.sort((a, b) => String(b.value.verifiedAt).localeCompare(String(a.value.verifiedAt)));
                  }
                  const off = state.cursor ? Number(state.cursor) : 0;
                  const results = entries.slice(off, off + state.limit);
                  const nextCursor = off + state.limit < entries.length ? String(off + state.limit) : null;
                  return { results, nextCursor };
                },
              };
              return qb;
            },
          };
        },
      };
    },
  };
}

test('C1/orgsources: store.list() enforces Forge limit<=100 and cursor-paginates 125 policies cleanly', async () => {
  const kvs = createStrictManifestEntityKvs(path.join(ROOT, 'manifest.yml'));
  assert.throws(() => kvs.entity('orgsource').query().index('by-source-key').limit(101), /ForgeEntityLimitError/);

  const orgStore = createOrgSourceStore({ kvs });
  for (let i = 0; i < 125; i++) {
    await orgStore.register({
      sourceKey: `POL-${String(i).padStart(3, '0')}`,
      title: `Policy ${i}`,
      pageId: String(1000 + i),
      pageUrl: i % 2 === 0 ? `/wiki/pages/${1000 + i}` : null,
      version: i + 1,
      registeredBy: i % 3 === 0 ? null : 'admin-1',
      registeredAt: '2026-12-01T12:00:00.000Z',
      status: i === 5 ? 'archived' : 'current',
      archived: i === 5,
      archivedAt: i === 5 ? '2026-11-30T00:00:00.000Z' : undefined,
      supersededBy: i === 5 ? 'POL-999' : undefined,
      repealed: i === 6 ? '2026-01-01' : undefined,
      labels: ['compliance', ...(i === 5 ? ['archived'] : [])],
      clauses: [{ id: '1', heading: 'Scope', text: `Rule ${i}` }],
    });
  }
  const allHeads = await orgStore.list();
  assert.equal(allHeads.length, 125, 'cursor pagination at limit<=100 must return all 125 org policies');
  assert.equal((await orgStore.keys()).length, 125);
});

test('C1/audit: auditResolvers.auditList and auditStore.list clamp limit<=100', async () => {
  const kvs = createStrictManifestEntityKvs(path.join(ROOT, 'manifest.yml'));
  const audit = createAuditStore({ kvs, now: NOW });
  await audit.record({ product: 'confluence', id: '42', accountId: null, summary: { total: 2, flagged: 1, verified: 1, unverifiable: 0 }, trigger: 'event' });
  await audit.record({ product: 'jira', id: 'L-9', accountId: 'acct-1', summary: { total: 1, flagged: 0, verified: 1, unverifiable: 0 }, trigger: 'manual' });
  const resolvers = createAuditResolvers({ audit, now: NOW });
  assert.equal((await resolvers.auditList({ payload: { limit: 5000 } })).results.length, 2);
  assert.equal((await audit.list({ limit: 500 })).results.length, 2);
});

test('C2/manifest: manifest.yml declares all 9 audit + 15 orgsource attrs and strict fake rejects undeclared attrs', async () => {
  const kvs = createStrictManifestEntityKvs(path.join(ROOT, 'manifest.yml'));
  assert.deepEqual(Object.keys(kvs.schemas.audit).sort(), [
    'accountId', 'flagged', 'id', 'product', 'total', 'trigger', 'unverifiable', 'verified', 'verifiedAt',
  ]);
  assert.deepEqual(Object.keys(kvs.schemas.orgsource).sort(), [
    'archived', 'archivedAt', 'chunks', 'clauses', 'labels', 'pageId', 'pageUrl',
    'registeredAt', 'registeredBy', 'repealed', 'sourceKey', 'status', 'supersededBy', 'title', 'version',
  ]);
  await assert.rejects(() => kvs.entity('audit').set('a:1', { verifiedAt: 't', rogue: 1 }), /ForgeUndeclaredAttributeError/);
  await assert.rejects(() => kvs.entity('orgsource').set('src:X', { sourceKey: 'X', rogueField: 1 }), /ForgeUndeclaredAttributeError/);
});

test('C2/orgsource-chunks: chunked orgsource head + chunk items conform to manifest.yml schema', async () => {
  const kvs = createStrictManifestEntityKvs(path.join(ROOT, 'manifest.yml'));
  const orgStore = createOrgSourceStore({ kvs });
  const head = await orgStore.register({
    sourceKey: 'BIG-POL', title: 'Big Policy', pageId: '777', version: 3, registeredAt: '2026-12-01T12:00:00.000Z',
    clauses: [
      { id: '1', heading: 'A', text: 'a'.repeat(180 * 1024) },
      { id: '2', heading: 'B', text: 'b'.repeat(180 * 1024) },
    ],
  });
  assert.ok(head.chunks >= 2);
  assert.equal((await orgStore.get('BIG-POL')).clauses.length, 2);
});

test('C3/bypass-1: actions.verifyCitation with 250KB quote keeps results + input strictly under 200KB', async () => {
  const acts = createActions({ now: NOW });
  const b1 = await acts.verifyCitation({ citation: 'GDPR Article 33', quote: 'Q'.repeat(250 * 1024) });
  assert.ok(byteSize(b1) < MAX_PAYLOAD_BYTES, `verifyCitation must be < 200KB, got ${byteSize(b1)}`);
  assert.equal(b1.truncated, true);
  assert.ok(Array.isArray(b1.results));
});

test('C3/bypass-2: fitPayload bounds 150x2KB citations strictly under 200KB', () => {
  const b2 = fitPayload({
    source: { type: 'text' },
    citations: Array.from({ length: 150 }, (_, i) => ({
      citation: `GDPR Article ${i + 1}`, type: 'statute', article: String(i + 1), clause: null,
      law: 'EU-GDPR-2016-679', law_hint: null, quote: 'q'.repeat(2048),
    })),
  });
  assert.ok(byteSize(b2) < MAX_PAYLOAD_BYTES, `150x2KB citations must be < 200KB, got ${byteSize(b2)}`);
  assert.equal(b2.truncated, true);
  assert.equal(b2.total, 150);
});

test('C3/bypass-2b: actions.extractCitations with 160x2KB quoted citations stays strictly under 200KB', async () => {
  const acts = createActions({ now: NOW });
  const text = Array.from({ length: 160 }, (_, i) => `GDPR Article ${(i % 99) + 1} states "${'q'.repeat(2000)}".`).join('\n');
  const out = await acts.extractCitations({ text });
  assert.ok(byteSize(out) < MAX_PAYLOAD_BYTES, `extractCitations must be < 200KB, got ${byteSize(out)}`);
  assert.equal(out.truncated, true);
});

test('C3/bypass-3: fitPayload bounds 30x8KB rows (incl. arbitrary oversized fields) strictly under 200KB', () => {
  const b3 = fitPayload({
    summary: { total: 30, flagged: 30, verified: 0, unverifiable: 0 },
    rows: Array.from({ length: 30 }, (_, i) => ({
      n: i + 1, citation: `Art ${i} ${'c'.repeat(4000)}`, reason_en: `Why ${'r'.repeat(4000)}`,
      verdict: 'ARTICLE_NOT_FOUND', flagged: true, blob: 'z'.repeat(8192),
    })),
  });
  assert.ok(byteSize(b3) < MAX_PAYLOAD_BYTES, `30x8KB rows must be < 200KB, got ${byteSize(b3)}`);
  assert.equal(b3.truncated, true);
});

test('C3/bypass-4: store.saveResult truncates 250KB markdown report under 200KB (<< 240KiB KVS limit)', async () => {
  const kvsMap = new Map();
  const store = createStore({
    kvs: {
      async set(k, v) { kvsMap.set(k, JSON.parse(JSON.stringify(v))); },
      async get(k) { return kvsMap.has(k) ? kvsMap.get(k) : null; },
    },
  });
  await store.saveResult('confluence', '777', {
    summary: { total: 1, flagged: 0, verified: 1, unverifiable: 0 },
    rows: [],
    markdown: 'M'.repeat(250 * 1024),
  }, 'u-1');
  const stored = await store.getResult('confluence', '777');
  assert.ok(Buffer.byteLength(JSON.stringify(stored), 'utf8') < 200 * 1024, 'KVS stored markdown report must stay < 200KB (<< 240KiB)');
  assert.equal(stored.truncated, true);
});

test('C4/IDOR-share: exportReport, getShareLink, publishReportPage, forwardReport block unauthorized caller before store.getResult', async () => {
  let storeReads = 0;
  const kvsMap = new Map();
  const baseStore = createStore({
    kvs: {
      async set(k, v) { kvsMap.set(k, JSON.parse(JSON.stringify(v))); },
      async get(k) { return kvsMap.has(k) ? kvsMap.get(k) : null; },
    },
  });
  const spyStore = {
    saveResult: (...a) => baseStore.saveResult(...a),
    async getResult(p, id) { storeReads++; return baseStore.getResult(p, id); },
  };
  await baseStore.saveResult('confluence', '999', buildReport([], { source: { type: 'confluence', id: '999', version: 4 } }), 'vp-legal');
  await baseStore.saveResult('jira', 'SEC-7', buildReport([], { source: { type: 'jira', key: 'SEC-7' } }), 'vp-legal');

  const err403 = Object.assign(new Error('HTTP 403 Forbidden'), { status: 403 });
  const unauthClient = {
    async getConfluencePage() { throw err403; },
    async getConfluencePageMeta() { throw err403; },
    async getJiraLabels() { throw err403; },
    async getJiraIssue() { throw err403; },
  };
  const share = createShareActions({ client: unauthClient, store: spyStore, now: NOW });
  const readsBefore = storeReads;

  for (const cid of ['999', '888']) {
    assert.equal((await share.exportReport({ contentId: cid }, { accountId: 'intern' })).status, 403);
    assert.equal((await share.getShareLink({ contentId: cid }, { accountId: 'intern' })).status, 403);
    assert.equal((await share.publishReportPage({ contentId: cid }, { accountId: 'intern' })).status, 403);
    assert.equal((await share.forwardReport({ contentId: cid, accountId: '557058:abc-123' }, { accountId: 'intern' })).status, 403);
  }
  for (const key of ['SEC-7', 'SEC-888']) {
    assert.equal((await share.exportReport({ issueKey: key }, { accountId: 'intern' })).status, 403);
    assert.equal((await share.forwardReport({ issueKey: key, accountId: '557058:abc-123' }, { accountId: 'intern' })).status, 403);
  }
  assert.equal(storeReads, readsBefore, 'unauthorized share requests must never touch store.getResult');
});

test('C4/IDOR-getStatus: resolverDefs.getStatus enforces read access without swallowing 403 or leaking KVS oracle', async () => {
  let storeReads = 0;
  const baseStore = createStore({
    kvs: {
      async set() {},
      async get(k) { return k === 'result:confluence:999' || k === 'result:jira:SEC-7' ? { summary: { total: 1 }, rows: [] } : null; },
    },
  });
  const spyStore = { async getResult(p, id) { storeReads++; return baseStore.getResult(p, id); } };
  const err403 = Object.assign(new Error('HTTP 403 Forbidden'), { status: 403 });
  const unauthClient = {
    async getConfluencePageMeta() { throw err403; },
    async getJiraLabels() { throw err403; },
  };
  const uiDefs = createUiResolverHandlers({
    client: unauthClient,
    store: spyStore,
    actions: {},
    share: {},
  });
  const conf999 = await uiDefs.getStatus({ context: { extension: { content: { id: '999' } } } });
  const conf888 = await uiDefs.getStatus({ context: { extension: { content: { id: '888' } } } });
  const jira7 = await uiDefs.getStatus({ context: { extension: { issue: { key: 'SEC-7' } } } });
  assert.deepEqual(conf999, conf888);
  assert.equal(conf999.error, 'API_ERROR');
  assert.equal(conf999.status, 403);
  assert.equal(jira7.error, 'API_ERROR');
  assert.equal(jira7.status, 403);
  assert.equal(storeReads, 0, 'unauthorized getStatus must never read cached KVS');
});

test('C4/getStatus-authorized: resolverDefs.getStatus returns stored report with currentVersion for authorized caller', async () => {
  const okDefs = createUiResolverHandlers({
    client: { async getConfluencePageMeta() { return { id: '999', version: 7 }; } },
    store: { async getResult() { return { summary: { total: 1 }, rows: [] }; } },
    actions: {},
    share: {},
  });
  const ok = await okDefs.getStatus({ context: { extension: { content: { id: '999' } } } });
  assert.equal(ok.currentVersion, 7);
});

test('Minor1/attribution: actions and share/rovo ignore spoofed payload.context.accountId when context.accountId is absent', async () => {
  const recorded = [];
  const baseStore = createStore({ kvs: { async set() {}, async get() { return null; } } });
  const okClient = {
    async getConfluencePage(id) { return { id, title: 'T', version: 2, url: '/wiki/pages/42', text: 'GDPR Article 33.' }; },
  };
  const acts = createActions({ client: okClient, store: baseStore, audit: { async record(r) { recorded.push(r); return r; } }, now: NOW });
  await acts.verifyContent({ contentId: '42', context: { accountId: 'SPOOFED-ADMIN' } }, {});
  assert.equal(recorded[0].accountId, null, 'actions must never trust payload.context.accountId');

  const rovoCalls = [];
  const rovoShare = createRovoShareActions({
    async exportReport(t, ctx) { rovoCalls.push(ctx); return { markdown: 'ok' }; },
    async getShareLink() { return { url: '/wiki/pages/42' }; },
    async publishReportPage() { return {}; },
    async forwardReport() { return {}; },
  });
  await rovoShare.exportReport({ contentId: '42', context: { accountId: 'SPOOFED-ADMIN' } }, {});
  assert.equal(rovoCalls[0].accountId, null, 'share/rovo must never trust payload.context.accountId');
});

test('C5/safeUrl: blocks protocol-relative //, /\\, leading whitespace/control chars, credentials, and UI Link helpers sanitize hrefs', () => {
  const malicious = [
    '//evil.example/x',
    '///evil.example/x',
    '/\\evil.example/x',
    '  //evil.example/x',
    '\thttps://evil.example/x',
    '\x00javascript:alert(1)',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'https://user:pass@example.com/phish',
    'https://',
    'http://',
  ];
  for (const u of malicious) {
    assert.equal(safeUrl(u), null, `safeUrl must reject ${JSON.stringify(u)}`);
    assert.equal(uiSafeUrl(u), null, `uiSafeUrl must reject ${JSON.stringify(u)}`);
  }
  assert.equal(safeUrl('https://eur-lex.europa.eu/eli/reg/2016/679/oj'), 'https://eur-lex.europa.eu/eli/reg/2016/679/oj');
  assert.equal(safeUrl('http://example.org/statute'), 'http://example.org/statute');
  assert.equal(safeUrl('/wiki/spaces/LEGAL/pages/201'), '/wiki/spaces/LEGAL/pages/201');
});

test('C5/renderers: share renderers and report renderers strip //evil.example protocol-relative links', () => {
  const rep = buildReport([{
    citation: 'GDPR Art 33', type: 'statute', law: 'EU-GDPR', article: '33',
    verdict: 'EXISTS_UNQUOTED', reason_en: 'Exists.', evidence: '//evil.example/steal',
  }], { asOf: '2026-12-01' });
  assert.ok(!toMarkdown(rep).includes('//evil.example'));
  assert.ok(!toConfluenceStorage(rep).includes('//evil.example'));
  assert.ok(!JSON.stringify(toJiraAdf(rep)).includes('//evil.example'));
  assert.ok(!toReportPageStorage(rep, { link: '//evil.example/x' }).includes('//evil.example'));
  assert.ok(!toForwardStorage(rep, { accountId: '557058:abc-123', link: '//evil.example/x' }).includes('//evil.example'));
  assert.ok(!JSON.stringify(toForwardAdf(rep, { accountId: '557058:abc-123', link: '//evil.example/x' })).includes('//evil.example'));
});

test('C5/ui-links: UI Kit 2 JSX Link components filter evidence, pageUrl, and result.url via safeUrl()', () => {
  const panelSrc = fs.readFileSync(path.join(ROOT, 'src/frontend/index.jsx'), 'utf8');
  const orgSrc = fs.readFileSync(path.join(ROOT, 'src/frontend/OrgSourcesPanel.jsx'), 'utf8');
  assert.match(panelSrc, /safeUrl\(r\.evidence\)/);
  assert.match(panelSrc, /safeUrl\(result\?\.url\)/);
  assert.match(orgSrc, /safeUrl\(r\.pageUrl\)/);
});

test('Minor3/events: consumer skips redundant second saveResult and preserves live verified result.version over stale body.version', async () => {
  let saves = 0;
  let stored = null;
  const store = {
    async saveResult(p, id, rep) { saves++; stored = JSON.parse(JSON.stringify(rep)); return stored; },
    async getResult() { return stored; },
  };
  const client = {
    async getConfluencePage(id) { return { id, title: 'Policy', version: 6, url: '/wiki/pages/42', text: 'GDPR Article 105.' }; },
  };
  const acts = createActions({ client, store, now: NOW, audit: { async record(r) { return r; } } });
  const ev = createEventHandlers({ actions: acts, store, client, now: NOW });
  const out = await ev.consumer({ body: { product: 'confluence', id: '42', version: 5 } });
  assert.equal(out.ok, true);
  assert.equal(saves, 1, 'consumer must not perform duplicate saveResult when verifyContent already saved live version');
  assert.equal(stored.version, 6, 'live verified version 6 must not be overwritten by stale queued version 5');
});

test('C6/metrics-sync: web/src/index.html, code/README.md, and Devpost_Update_Package.md match real eval/report.json & laws.js byte size', () => {
  const reportJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/report.json'), 'utf8'));
  const cross = reportJson.modes.crossref.splits.test.detection;
  const pStr = `${(cross.precision * 100).toFixed(1)}%`;
  const rStr = `${(cross.recall * 100).toFixed(1)}%`;
  const f1Str = `${(cross.f1 * 100).toFixed(1)}%`;
  assert.equal(`${pStr}/${rStr}/${f1Str}`, '93.2%/47.8%/63.2%');

  const lawsBytes = fs.statSync(path.join(ROOT, 'src/corpus/laws.js')).size;
  const lawsMiB = `${(lawsBytes / (1024 * 1024)).toFixed(2)} MiB`;
  assert.equal(lawsMiB, '4.47 MiB');

  const optionalDocs = [
    path.resolve(ROOT, '../materials/Devpost_Update_Package.md'),
    path.resolve(ROOT, '../materials/Codegeist_2026_Devpost_Submission_Package.md'),
  ].filter((p) => fs.existsSync(p));
  const docsToCheck = [
    path.join(ROOT, 'web/src/index.html'),
    path.join(ROOT, 'README.md'),
    ...optionalDocs,
  ];
  for (const docPath of docsToCheck) {
    const txt = fs.readFileSync(docPath, 'utf8');
    assert.ok(txt.includes(pStr) && txt.includes(rStr), `${path.basename(docPath)} must include ${pStr} & ${rStr}`);
    assert.ok(!txt.includes('94.1%') && !txt.includes('41.7%') && !txt.includes('3.65 MB'), `${path.basename(docPath)} has stale metrics`);
  }
  assert.ok(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').includes(lawsMiB));
  for (const docPath of optionalDocs) {
    assert.ok(fs.readFileSync(docPath, 'utf8').includes(lawsMiB), `${path.basename(docPath)} must include ${lawsMiB}`);
  }
});

// ── 10. Fresh Cloud Site Zero-Crash Hardening (UI Kit verifyNow, ErrorBoundary, OrgAdmin) ──

test('V2/ui-verifyNow: invoke("verifyNow") with empty payload resolves Confluence pageId & Jira issueKey from Forge context.extension', async () => {
  const kvsMap = new Map();
  const store = createStore({
    kvs: {
      async set(k, v) { kvsMap.set(k, JSON.parse(JSON.stringify(v))); },
      async get(k) { return kvsMap.has(k) ? kvsMap.get(k) : null; },
    },
  });
  const recorded = [];
  const audit = { async record(r) { recorded.push(r); return r; } };
  const client = {
    async getConfluencePage(id) {
      return { id, title: 'Fresh Site Policy', version: 1, spaceId: '10', url: `/wiki/pages/${id}`, text: 'GDPR Article 105 imposes fake criminal fines.' };
    },
    async getJiraIssue(key) {
      return { key, summary: 'Fresh Jira Ticket', url: `/browse/${key}`, text: 'FRCP Rule 99 mandates auto sanctions.' };
    },
    async postConfluenceFooterComment() {},
    async addConfluenceLabels() {},
    async postJiraComment() {},
    async addJiraLabels() {},
  };
  const acts = createActions({ client, store, audit, now: NOW });
  const defs = createUiResolverHandlers({ client, store, actions: acts, share: {} });

  // Simulate exact UI Kit invoke('verifyNow') call where req.payload is {} and target lives in req.context.extension.
  const confRep = await defs.verifyNow({ payload: {}, context: { accountId: 'judge-1', extension: { content: { id: '777' } } } });
  assert.equal(confRep.error, undefined, 'Confluence verifyNow must not fail with NO_TARGET');
  assert.equal(confRep.source.type, 'confluence');
  assert.equal(confRep.source.id, '777');
  assert.equal(confRep.summary.flagged, 1);

  const jiraRep = await defs.verifyNow({ payload: {}, context: { accountId: 'judge-1', extension: { issue: { key: 'FRESH-1' } } } });
  assert.equal(jiraRep.error, undefined, 'Jira verifyNow must not fail with NO_TARGET');
  assert.equal(jiraRep.source.type, 'jira');
  assert.equal(jiraRep.source.key, 'FRESH-1');
  assert.equal(jiraRep.summary.flagged, 1);

  assert.deepEqual(recorded.map((r) => [r.product, r.id, r.trigger, r.accountId]), [
    ['confluence', '777', 'manual', 'judge-1'],
    ['jira', 'FRESH-1', 'manual', 'judge-1'],
  ]);
});

test('V2/ui-error-wrapping: resolverDefs.verifyNow & postReport return structured API_ERROR instead of throwing across Forge Bridge', async () => {
  const err403 = Object.assign(new Error('Atlassian API request failed: HTTP 403 Forbidden'), { status: 403 });
  const client = {
    async getConfluencePage() { throw err403; },
    async getJiraIssue() { throw err403; },
  };
  const acts = createActions({ client, store: { async saveResult() {}, async getResult() { return null; } }, now: NOW });
  const defs = createUiResolverHandlers({ client, store: {}, actions: acts, share: {} });

  const vOut = await defs.verifyNow({ payload: {}, context: { extension: { content: { id: '403' } } } });
  assert.equal(vOut.error, 'API_ERROR');
  assert.equal(vOut.status, 403);

  const pOut = await defs.postReport({ payload: {}, context: { extension: { issue: { key: 'SEC-1' } } } });
  assert.equal(pOut.error, 'API_ERROR');
  assert.equal(pOut.status, 403);
});

test('V2/rovo-share-context: share/rovo resolves Confluence/Jira targets from Forge context.extension as fallback', async () => {
  const seen = [];
  const rovoShare = createRovoShareActions({
    async exportReport(t, ctx) { seen.push([t, ctx.accountId]); return { markdown: '# ok' }; },
    async getShareLink() { return { url: '/wiki/pages/42' }; },
    async publishReportPage() { return { published: true }; },
    async forwardReport() { return { forwarded: true }; },
  });
  const out = await rovoShare.exportReport({}, { accountId: 'u-rovo', extension: { content: { id: '42' } } });
  assert.equal(out.markdown, '# ok');
  assert.deepEqual(seen, [[{ contentId: '42', issueKey: undefined }, 'u-rovo']]);
});

test('V2/org-admin-resilience: list() survives concurrently deleted chunked policy & refresh() preserves registeredBy', async () => {
  const saved = [];
  const store = {
    async list() { return [{ sourceKey: 'GHOST-1', title: 'Deleted', chunks: 2 }]; },
    async get(k) {
      if (k === 'GHOST-1') return null;
      return { sourceKey: 'POL-7', pageId: '501', registeredBy: 'admin-1', clauses: [] };
    },
    async register(rec) { saved.push(rec); return rec; },
  };
  const client = {
    async getConfluencePage(id) { return { id, title: 'Policy 7', status: 'current', version: 2, url: '/wiki/pages/501', text: '§ 1 Rule\nKeep logs.' }; },
  };
  const admin = createOrgSourceAdmin({ store, client, now: NOW });
  const listed = await admin.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].clauses, 0, 'null chunked policy lookup must not crash list()');

  await admin.refresh('POL-7');
  assert.equal(saved[0].registeredBy, 'admin-1', 'refresh without new accountId must preserve registeredBy');
  await admin.refresh('POL-7', { accountId: 'admin-2' });
  assert.equal(saved[1].registeredBy, 'admin-2', 'refresh with context.accountId must update registeredBy');
});

test('V2/ui-error-boundary: ErrorBoundary wraps both UI Kit entrypoints (index.jsx and admin.jsx)', () => {
  const ebPath = path.join(ROOT, 'src/frontend/ErrorBoundary.jsx');
  assert.ok(fs.existsSync(ebPath), 'ErrorBoundary.jsx must exist');
  const idx = fs.readFileSync(path.join(ROOT, 'src/frontend/index.jsx'), 'utf8');
  const adm = fs.readFileSync(path.join(ROOT, 'src/frontend/admin.jsx'), 'utf8');
  assert.match(idx, /<ErrorBoundary\b/);
  assert.match(adm, /<ErrorBoundary\b/);
});
