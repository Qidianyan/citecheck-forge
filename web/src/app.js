// Playground: runs the real CiteCheck verifier core AND Forge Confluence orgsources engine in the browser.
// Every deterministic verdict makes zero network calls.
// Optional: an advisory LLM re-check that the user switches on (OFF by default, and the server can disable it).
import { verify } from './core/index.js';
import { parseClauses } from './orgsources/parse.js';
import { verifyOrgCitations } from './orgsources/verify.js';
import { buildReport, toMarkdown } from './handlers/report.js';
import { reportHtml, esc } from './render.js';
import { SAMPLES } from './samples.js';
import { ICONS } from './icons.js';
import { advisoryCandidates, advisoryHtml, fetchStatus, recheck } from './advisoryClient.js';

const $ = (id) => document.getElementById(id);
const DEFAULT_PROC_TEXT = [
  '§ 1 Scope',
  'Applies to all vendor contracts and software subscriptions across business units.',
  '§ 3 Vendor security onboarding',
  'Every external software vendor must complete an ISO 27001 or SOC 2 Type II security review before contract execution.',
  '§ 7 Approval limits and CFO sign-off',
  'Purchase orders exceeding USD 50,000 require written approval from the Chief Financial Officer and General Counsel.',
].join('\n');

let lastMarkdown = '';
let lastReport = null;
let activeFilter = 'all';

function browserOrgStore() {
  const procStatus = $('policy-status')?.value || 'current';
  const procText = $('policy-text')?.value ?? DEFAULT_PROC_TEXT;
  const proc = {
    sourceKey: 'PROC-2026',
    title: 'Global Procurement Policy',
    pageId: '201',
    pageUrl: null,
    status: procStatus,
    archived: procStatus === 'archived',
    clauses: parseClauses(procText, { sourceKey: 'PROC-2026', title: 'Global Procurement Policy' }).clauses,
  };
  const legacy = {
    sourceKey: 'POL-OLD',
    title: 'Legacy Data Retention Policy (2022)',
    pageId: '202',
    pageUrl: null,
    status: 'archived',
    archived: true,
    supersededBy: 'POL-7',
    clauses: parseClauses('§ 3 Log retention\nCustomer access logs are retained indefinitely on legacy storage.', { sourceKey: 'POL-OLD' }).clauses,
  };
  const map = new Map([['PROC-2026', proc], ['POL-OLD', legacy]]);
  return {
    async keys() { return [...map.keys()]; },
    async get(k) { return map.get(k) ?? null; },
  };
}

function updatePolicyPill() {
  const pill = $('policy-state-pill');
  const sel = $('policy-status');
  if (!pill || !sel) return;
  const archived = sel.value === 'archived';
  pill.textContent = archived ? 'Archived (H5)' : 'Active';
  pill.classList.toggle('policy-pill--archived', archived);
}

function renderFiltered() {
  if (!lastReport) return;
  const baseRows = [...lastReport.rows].sort((a, b) => Number(Boolean(b.flagged)) - Number(Boolean(a.flagged)) || (a.n ?? 0) - (b.n ?? 0));
  const filteredRows = activeFilter === 'all'
    ? baseRows
    : activeFilter === 'flagged'
      ? baseRows.filter((r) => r.flagged)
      : activeFilter === 'verified'
        ? baseRows.filter((r) => r.verdict === 'EXISTS_CONSISTENT' || r.verdict === 'EXISTS_UNQUOTED')
        : baseRows.filter((r) => r.verdict === 'UNVERIFIABLE');
  $('out').innerHTML = reportHtml({ ...lastReport, rows: filteredRows }, ICONS);
}

async function runCheck() {
  const text = $('text').value;
  const asOf = $('asof').value || '2026-12-01';
  const country = $('country').value || null;
  const t0 = performance.now();
  try {
    const coreRows = verify(text, { asOf, country, crossref: true });
    const orgRows = await verifyOrgCitations(text, { store: browserOrgStore(), asOf });
    const dup = (r) => !r.law && orgRows.some((o) => o.sentence === r.sentence && String(o.article) === String(r.article));
    const results = [...coreRows.filter((r) => !dup(r)), ...orgRows];
    const report = buildReport(results, { asOf, source: { kind: 'playground' } });
    lastReport = report;
    activeFilter = 'all';
    for (const b of document.querySelectorAll('#filters .filter-btn')) {
      b.setAttribute('aria-pressed', String(b.dataset.filter === 'all'));
    }
    const filtersEl = $('filters');
    if (filtersEl) filtersEl.hidden = report.rows.length === 0;
    renderFiltered();
    lastMarkdown = toMarkdown(report);
    $('copy').disabled = report.rows.length === 0;
    if ($('adv').checked && !$('adv').disabled) runAdvisory(report.rows);
    const ms = Math.round(performance.now() - t0);
    $('status').textContent = report.rows.length
      ? `${report.summary.total} citation(s) checked in ${ms} ms, law in force as of ${asOf}.`
      : 'No citations found.';
  } catch (e) {
    $('out').innerHTML = `<p class="err">Something went wrong while checking: ${esc(e && e.message)}. Try a shorter text or reload the page.</p>`;
    $('copy').disabled = true;
    $('status').textContent = 'Check failed.';
  }
}

async function copyMarkdown() {
  if (!lastMarkdown) return;
  try {
    await navigator.clipboard.writeText(lastMarkdown);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = lastMarkdown; ta.setAttribute('readonly', ''); ta.style.position = 'absolute'; ta.style.left = '-9999px';
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  $('status').textContent = 'Markdown report copied to the clipboard.';
}

async function runAdvisory(rows) {
  const items = $('out').querySelectorAll('li.row');
  for (const { r, i } of advisoryCandidates(rows)) {
    const li = items[i]; if (!li) continue;
    const slot = document.createElement('div'); slot.className = 'adv adv--muted'; slot.textContent = 'Advisory re-check running…';
    li.querySelector('.row__body').appendChild(slot);
    const res = await recheck(r);
    slot.outerHTML = advisoryHtml(res);
  }
}

async function initAdvisory() {
  const st = await fetchStatus();
  $('adv').checked = false;
  if (st.enabled) { $('adv').disabled = false; $('adv-note').textContent = 'Off by default. When on, an LLM gives a second opinion on up to 3 statements. The verdict itself never changes.'; }
  else { $('adv').disabled = true; $('adv-note').textContent = 'Switched off on this server. Every verdict here comes from the deterministic checker.'; }
}

function loadSample(s, btn) {
  $('text').value = s.text;
  $('country').value = s.country || '';
  for (const b of document.querySelectorAll('#samples .chip')) b.setAttribute('aria-pressed', String(b === btn));
  void runCheck();
}

function init() {
  const policyTa = $('policy-text');
  if (policyTa) {
    policyTa.value = DEFAULT_PROC_TEXT;
    policyTa.addEventListener('change', () => { void runCheck(); });
  }
  const policySel = $('policy-status');
  if (policySel) {
    policySel.addEventListener('change', () => { updatePolicyPill(); void runCheck(); });
    updatePolicyPill();
  }
  for (const b of document.querySelectorAll('#filters .filter-btn')) {
    b.addEventListener('click', () => {
      activeFilter = b.dataset.filter || 'all';
      for (const x of document.querySelectorAll('#filters .filter-btn')) x.setAttribute('aria-pressed', String(x === b));
      renderFiltered();
    });
  }
  const box = $('samples');
  for (const s of SAMPLES) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip'; b.textContent = s.label; b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => loadSample(s, b));
    box.appendChild(b);
  }
  $('form').addEventListener('submit', (e) => { e.preventDefault(); void runCheck(); });
  $('copy').addEventListener('click', copyMarkdown);
  initAdvisory();
  const first = box.querySelector('.chip');
  loadSample(SAMPLES[0], first);
}

init();
