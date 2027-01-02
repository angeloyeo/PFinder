// Served by the private review Worker after authorization.
export const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><title>Staff review · PFinder</title>
<link rel="stylesheet" href="/review/style.css"><script src="/review/app.js" defer></script></head>
<body><header><div class="brand"><span class="brand-symbol" aria-hidden="true">P</span><b>PFinder</b><span class="divider"></span><span class="brand-context">Staff</span></div>
<div class="identity"><span id="environment" hidden>Local preview</span><span id="email"></span><a id="logout" href="/cdn-cgi/access/logout" hidden>Log out</a></div></header>
<div id="notice" role="status" aria-live="polite"></div>
<main id="desk"><aside aria-labelledby="listHeading"><div class="asideHead"><h1 id="listHeading">Review queue</h1>
<div class="filters"><label>Country<select id="country"><option value="ALL">All countries</option></select></label><label id="filterLabel">Decision status<select id="filter">
<option value="pending">Awaiting review</option><option value="deferred">Deferred</option><option value="confirmed">Confirmed use</option><option value="rejected">Mention only or no evidence of use</option>
</select></label><details id="holdReasonFilter" hidden><summary>Backfill hold reason <span id="holdReasonSelection">All reasons</span></summary><div id="holdReasonOptions" role="group" aria-label="Backfill hold reasons"></div></details></div><p id="rankNote">Papers with an inconclusive automated check and full text or supplementary material to inspect appear first.</p></div><ul id="candidates" aria-label="Candidate papers"></ul>
<div class="pager"><button type="button" id="prev" disabled aria-label="Previous page">Previous</button><span id="pageNo"></span><button type="button" id="next" disabled aria-label="Next page">Next</button></div>
</aside>
<section id="workspace" aria-label="Selected paper"><div id="empty">Loading the review queue…</div>
<article id="article" hidden><div class="paperHead"><div id="meta"></div><h2 id="title" tabindex="-1"></h2><a id="doi" target="_blank" rel="noopener noreferrer"></a></div>
<div class="columns"><section class="material" aria-label="Paper and evidence">
<div class="card"><h3>Review materials</h3><dl>
<dt>Why this paper is in the queue</dt><dd id="hints"></dd>
<dt>Countries in the review queue</dt><dd id="reviewCountries"></dd>
<dt>Author affiliations</dt><dd id="affiliations"></dd><dt>Full text and verification sources</dt><dd id="links"></dd><dt>Supplementary material and public capsules</dt><dd id="supplements"></dd>
<dt>Sentences found by the automated check</dt><dd id="sentences"></dd>
<dt>Why the automated check was inconclusive</dt><dd id="reason"></dd></dl></div>
<details class="card history"><summary>Decision history <span id="historyCount"></span></summary><ol id="history"></ol></details></section>
<section class="actions" aria-label="Decision and archive update"><form id="decisionForm" class="card"><h3 id="formHeading">Record a decision</h3>
<fieldset class="verdicts"><legend>Decision</legend>
<label><input type="radio" name="verdict" value="confirmed" required>Confirmed use</label>
<label><input type="radio" name="verdict" value="rejected">Mention only or no evidence of use</label>
<label><input type="radio" name="verdict" value="deferred">Defer decision</label></fieldset>
<div id="proof" hidden><fieldset class="products"><legend>Products used <small>(required)</small></legend>
<label><input type="checkbox" name="product" value="MATLAB">MATLAB</label>
<label><input type="checkbox" name="product" value="Simulink">Simulink</label></fieldset>
<label class="field">Evidence quote <small>(required)</small><textarea id="quote" rows="3" maxlength="8000"></textarea></label>
<label class="field">Source URL <small>(required)</small><input id="source" type="url" placeholder="https://" maxlength="4000"></label></div>
<details><summary>Publication metadata (optional)</summary>
<p class="muted" id="manualMetadataHelp">Fill in a field only to supply or correct metadata for this DOI. Leave it blank to use the existing value. Saved values can be published with a confirmed decision.</p>
<label class="field">Title <small>(Optional)</small><input id="manualTitle" type="text" maxlength="1000" aria-describedby="manualMetadataHelp"></label>
<label class="field">Authors <small>(Optional)</small><textarea id="manualAuthors" rows="3" maxlength="8000" aria-describedby="manualMetadataHelp manualAuthorsHelp"></textarea></label>
<label class="field">MATLAB release <small>(Optional)</small><input id="manualReleases" type="text" maxlength="300" placeholder="R2023a, R2024b" aria-describedby="manualMetadataHelp"></label>
<p class="muted" id="manualAuthorsHelp">Enter one author per line in publication order.</p></details>
<label class="field">Staff note <small>(optional)</small><textarea id="memo" rows="2" maxlength="4000"></textarea></label>
<button id="save" class="primary" type="submit">Save and review next</button></form>
<div id="application" class="card" hidden><h3>Review the update</h3><dl><dt>Saved decision</dt><dd id="appVerdict"></dd><dt>What will change</dt><dd id="appEffect"></dd>
<div id="appEvidence"><dt>Products and evidence quote</dt><dd id="appQuote"></dd><dt>Source URL</dt><dd id="appSource"></dd></div>
<div id="appMetadata" hidden><dt>Staff-entered publication metadata</dt><dd id="appMetadataValues"></dd></div></dl>
<p id="appNote"></p><button id="apply" class="primary" type="button">Queue update</button><button id="edit" type="button">Edit decision</button><button id="refresh" type="button" hidden>Refresh status</button></div>
</section></div></article></section></main></body></html>`;

export const css = `
/* Color, typography, wordmark and controls follow the public PFinder stylesheet. */
:root {
  --ink:#111; --muted:#65656b; --line:#e5e5e8; --blue:#345ddb; --bg:#fff;
  --wash:#fafafb; --selection:#f5f8fd; --control:#d4d4d8; --focus:#819ee9;
}
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.65 Arial,"Segoe UI","Malgun Gothic",sans-serif; }
button,select,textarea,input { font:inherit; color:inherit; }
button,select { cursor:pointer; }
button { border:1px solid var(--control); border-radius:4px; background:#fff; color:#222; padding:6px 13px; line-height:1.45; }
button:hover:enabled { background:#f4f4f5; }
:focus-visible { outline:3px solid var(--focus); outline-offset:3px; }
button:disabled { cursor:default; opacity:.4; }
[hidden] { display:none!important; }
header { display:flex; align-items:center; gap:40px; min-height:65px; padding:0 30px; border-bottom:1px solid var(--line); background:#fff; position:sticky; top:0; z-index:2; }
.brand,.identity,nav { display:flex; align-items:center; }
.brand { gap:9px; font-size:25px; line-height:1.25; font-weight:750; letter-spacing:-1px; }
.brand b { font:inherit; }
.brand-symbol { display:grid; place-items:center; width:29px; height:30px; border-radius:3px; background:#111; color:white; font-size:22px; }
.brand .divider { height:18px; background:var(--line); width:1px; margin:0 1px; }
.brand-context { font-size:13px; letter-spacing:0; font-weight:500; color:var(--muted); }
.identity { margin-left:auto; gap:10px; flex-wrap:wrap; color:var(--muted); font-size:12px; }
#environment { color:#24465f; background:#edf5fb; border-radius:4px; padding:2px 8px; }
nav { align-self:stretch; gap:24px; }
nav button { border:0; border-bottom:2px solid transparent; border-radius:0; background:transparent; color:#333; padding:4px 3px 2px; }
nav button:hover:enabled { color:var(--blue); background:transparent; }
nav button[aria-pressed=true] { color:var(--ink); border-bottom-color:var(--ink); font-weight:700; }
#notice { padding:7px 30px; background:var(--selection); border-bottom:1px solid #c9d7ee; color:#284f99; }
#notice:empty { display:none; }
#notice.error { background:#fff0ed; color:#903523; border-color:#f1d6ce; }
main { display:grid; grid-template-columns:minmax(252px,23vw) minmax(0,1fr); min-height:calc(100vh - 65px); }
aside { background:white; border-right:1px solid var(--line); display:flex; flex-direction:column; align-self:start; position:sticky; top:65px; max-height:calc(100dvh - 65px); }
.asideHead { padding:23px 20px 16px; background:var(--wash); }
h1,h2,h3,p,ul,ol,dl,dd,fieldset { margin:0; }
h1 { font-size:21px; letter-spacing:-.04em; }
h2 { font-size:clamp(23px,2.15vw,33px); line-height:1.28; letter-spacing:-.025em; margin:7px 0 8px; overflow-wrap:anywhere; }
h3 { font-size:17px; letter-spacing:-.03em; }
.filters { margin-top:15px; display:grid; grid-template-columns:minmax(85px,1fr) minmax(110px,1.4fr); gap:8px; }
.filters label,.field,legend { font-weight:650; font-size:13px; }
#holdReasonFilter { grid-column: 1 / -1; min-width: 0; border:1px solid #bfbfc6; border-radius:4px; background:white; }
#holdReasonFilter summary { cursor:pointer; padding:7px 8px; font-weight:650; font-size:13px; }
#holdReasonSelection { margin-left:4px; color:var(--muted); font-weight:400; }
#holdReasonOptions { max-height:180px; overflow:auto; }
#holdReasonOptions label { display:flex; align-items:center; gap:8px; padding:5px 8px; cursor:pointer; }
select,input[type=url],textarea { border:1px solid #bfbfc6; border-radius:4px; background:white; width:100%; padding:7px 8px; line-height:1.5; }
select { margin-top:3px; }
#rankNote { margin-top:10px; color:var(--muted); font-size:12px; line-height:1.5; }
#candidates { list-style:none; padding:0; overflow-y:auto; min-height:80px; scrollbar-width:thin; }
#candidates li { border-top:1px solid var(--line); }
.candidate { width:100%; display:block; text-align:left; padding:12px 18px; border:0; border-left:4px solid transparent; border-radius:0; }
.candidate:focus-visible { outline-offset:-3px; }
.candidate:hover:enabled { background:var(--wash); }
.candidate[aria-current=true] { background:var(--selection); border-left-color:var(--blue); }
.candidate[aria-current=true] strong { color:#284f99; }
.candidate strong { display:block; font-size:14px; line-height:1.45; font-weight:600; overflow-wrap:anywhere; }
.candidate span,#meta,.muted { color:var(--muted); font-size:12px; }
.candidate span { display:block; margin-bottom:3px; }
#candidates .listEmpty { padding:20px; color:var(--muted); }
.pager { padding:10px 16px; display:flex; gap:8px; align-items:center; justify-content:space-between; border-top:1px solid var(--line); font-size:12px; }
#workspace { padding:clamp(18px,2.3vw,36px); min-width:0; }
#empty { color:var(--muted); padding:26px; border:1px solid var(--line); border-radius:6px; }
.paperHead { margin-bottom:22px; }
#title { scroll-margin-top:76px; }
#meta { font-weight:600; }
a { color:var(--blue); text-decoration:none; overflow-wrap:anywhere; }
a:hover { text-decoration:underline; }
#doi { font-size:14px; }
.columns { display:grid; grid-template-columns:minmax(0,1.14fr) minmax(280px,.86fr); align-items:start; gap:15px; }
.material { display:grid; gap:12px; }
.card { background:white; border:1px solid var(--line); border-radius:6px; padding:clamp(15px,1.6vw,24px); min-width:0; }
.card h3 { margin-bottom:13px; }
dt { font-size:12px; font-weight:700; color:#52525b; margin:14px 0 4px; }
dd { overflow-wrap:anywhere; white-space:pre-line; }
dd p+p,#history p+p { margin-top:5px; }
.unknown { color:var(--muted); }
#hints p:first-child { font-weight:600; }
.linkList { display:flex; gap:6px; flex-wrap:wrap; }
.linkList a { padding:3px 8px; border:1px solid #c9d7ee; border-radius:4px; color:#284f99; background:var(--selection); font-size:13px; }
.linkList a:hover { background:#eaf1fc; }
.quote { border-inline-start:2px solid var(--line); color:#52525b; padding:4px 14px; white-space:pre-wrap; }
.history summary { cursor:pointer; font-weight:650; }
.history summary span,.historyMeta,#appNote { font-size:12px; color:var(--muted); }
#history { list-style:none; padding:0; }
#history li { border-top:1px solid var(--line); margin-top:12px; padding-top:10px; overflow-wrap:anywhere; }
fieldset { min-width:0; border:0; padding:0; }
legend { padding:0; margin:0 0 7px; }
.verdicts label,.products label { display:flex; align-items:center; gap:7px; cursor:pointer; }
.verdicts label { border:1px solid var(--control); padding:7px 9px; border-radius:4px; margin-bottom:6px; }
.verdicts label:has(input:checked) { border-color:var(--blue); background:var(--selection); color:#284f99; }
input[type=radio],input[type=checkbox] { width:16px; height:16px; margin:0; accent-color:var(--blue); flex:none; }
.products label { display:inline-flex; margin:0 16px 3px 0; }
.products,.field { display:block; margin-top:13px; }
.field input,.field textarea { display:block; margin-top:4px; font-weight:400; }
textarea { resize:vertical; min-height:46px; }
small { font-size:11px; font-weight:400; color:var(--muted); }
.primary { background:#111; border-color:#111; color:white; font-weight:650; padding:9px 14px; width:100%; margin-top:16px; }
.primary:hover:enabled { background:#333; }
.actions>.card+.card { margin-top:12px; }
#appNote { margin-top:12px; }
#edit,#refresh { margin-top:10px; }
@media(max-width:1040px) {
  .columns { grid-template-columns:minmax(0,1fr); }
  header { gap:20px; }
  .material { gap:8px; }
}
@media(max-width:700px) {
  header { gap:10px; flex-wrap:wrap; padding:10px 14px; position:static; }
  .identity { max-width:100%; gap:5px; }
  .brand { font-size:22px; }
  nav { gap:8px; }
  main { display:block; }
  aside { position:static; max-height:none; border-right:0; border-bottom:1px solid var(--line); }
  .asideHead { padding:12px 14px; }
  .filters { margin-top:4px; }
  #candidates { max-height:180px; }
  .candidate { padding:6px 12px; }
  .pager { padding:6px 14px; }
  #workspace { padding:16px; }
}
`;

export const js = String.raw`
'use strict';
const el = id => document.getElementById(id);
const buttons = name => Array.from(document.querySelectorAll('input[name="' + name + '"]'));
const unknown = 'No verified information';
const verdicts = {pending:'Awaiting review',confirmed:'Confirmed use',rejected:'Mention only or no evidence of use',deferred:'Deferred'};
const applications = {none:'Not yet queued',queued:'Update queued',applied:'Update applied',failed:'Update failed'};
const regions = new Intl.DisplayNames(['en'], {type:'region'});
const form = el('decisionForm');
const state = {cursor:null, back:[], items:[], next:null, detail:null, dirty:false, busy:false, preview:false, focusNext:null};

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (className) item.className = className;
  return item;
}
function message(text, error=false) {
  el('notice').textContent = text;
  el('notice').className = error ? 'error' : '';
}
async function run(operation) {
  if (state.busy) return;
  const previousFocus = document.activeElement;
  state.busy = true;
  el('desk').inert = true;
  el('desk').setAttribute('aria-busy', 'true');
  try { await operation(); }
  catch (err) { message(err.message || 'Could not complete this action. Please try again.', true); }
  finally {
    el('desk').inert = false;
    el('desk').removeAttribute('aria-busy');
    state.busy = false;
    const target = state.focusNext || previousFocus;
    state.focusNext = null;
    if (target?.isConnected && target !== document.body && target.getClientRects().length) target.focus({preventScroll:true});
  }
}
async function api(endpoint, params={}, body=null) {
  const url = new URL('/review/api/' + endpoint, location.origin);
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) value.forEach(item => url.searchParams.append(key, item));
    else if (value != null) url.searchParams.set(key, value);
  }
  const response = await fetch(url, body ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('Sign in with an authorized staff account, then reopen the review page.');
    if (response.status === 409) throw new Error('This decision has changed or is queued for an update. Copy any unsaved work, then reopen the paper to see its latest decision.');
    throw new Error(data.error || 'Could not process the request. Please try again.');
  }
  return data;
}
function leave() { return !state.dirty || window.confirm('Discard your unsaved changes to this decision?'); }
el('logout').onclick = e => {
  if (state.busy || !leave()) { e.preventDefault(); return; }
  state.dirty = false;
};
function external(url, label) {
  try {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol)) return null;
    const link = node('a', label || url);
    link.href = parsed.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  } catch { return null; }
}
function lines(id, values, quote=false) {
  const box = el(id);
  box.replaceChildren();
  if (!values?.length) { box.append(node('span', unknown, 'unknown')); return; }
  for (const value of values) box.append(node('p', value, quote ? 'quote' : ''));
}
function sourceLinks(id, links) {
  const box = el(id);
  box.replaceChildren();
  const valid = (links || []).map(link => external(link.url, link.label)).filter(Boolean);
  if (valid.length) { box.className='linkList'; box.append(...valid); }
  else { box.className='unknown'; box.textContent=unknown; }
}
function clock(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isFinite(d.valueOf()) ? d.toLocaleString('en', {dateStyle:'medium', timeStyle:'long'}) : value;
}
function renderHistory(rows) {
  el('historyCount').textContent = '(' + rows.length + ')';
  el('history').replaceChildren();
  if (!rows.length) el('history').append(node('li', 'No decisions recorded yet.', 'muted'));
  for (const entry of rows) {
    const row = node('li');
    row.append(node('strong', 'v' + entry.revision + ' · ' + verdicts[entry.verdict]),
      node('p', entry.actor + ' · ' + clock(entry.createdAt), 'historyMeta'));
    if (entry.products?.length) row.append(node('p', entry.products.join(', ')));
    if (entry.quote) row.append(node('p', entry.quote, 'quote'));
    if (entry.sourceUrl) { const a = external(entry.sourceUrl); if (a) row.append(a); }
    if (entry.memo) row.append(node('p', 'Staff note · ' + entry.memo));
    if (entry.title) row.append(node('p', 'Title · ' + entry.title));
    if (entry.authors) row.append(node('p', 'Authors · ' + entry.authors.split('\\n').join(', ')));
    if (entry.matlabReleases) row.append(node('p', 'MATLAB releases · ' + entry.matlabReleases));
    if (entry.applyState && entry.applyState !== 'none') {
      row.append(node('p', [applications[entry.applyState],entry.requestedBy,clock(entry.appliedAt || entry.requestedAt)].filter(Boolean).join(' · '), 'historyMeta'));
      if (entry.applyError) row.append(node('p', entry.applyError));
    }
    el('history').append(row);
  }
}
function proofFields() {
  const verdict = form.elements.verdict.value;
  const needed = verdict === 'confirmed';
  buttons('verdict')[0].setCustomValidity(verdict ? '' : 'Choose a decision.');
  el('proof').hidden = !needed;
  el('quote').required = el('source').required = needed;
  buttons('product')[0].setCustomValidity(needed && !buttons('product').some(x=>x.checked) ? 'Select at least one product used in the paper.' : '');
  el('quote').setCustomValidity(needed && !el('quote').value.trim() ? 'Enter the sentence that confirms product use.' : '');
  const source = el('source');
  const url = source.value.trim();
  source.setCustomValidity(needed && (!/^https?:\/\//i.test(url) || /\s/.test(url) || source.validity.typeMismatch)
    ? 'Enter the HTTP or HTTPS URL where you found the evidence.' : '');
}
function recordForm(data) {
  form.reset();
  const current = data.decision;
  buttons('verdict').forEach(x=>{ x.checked = current?.verdict === x.value; });
  buttons('product').forEach(x=>{ x.checked = current?.products?.includes(x.value) || false; });
  el('quote').value = current?.quote || '';
  el('source').value = current?.sourceUrl || '';
  el('memo').value = current?.memo || '';
  el('manualTitle').value = current?.title || '';
  el('manualReleases').value = current?.matlabReleases || '';
  el('manualAuthors').value = current?.authors || '';
  el('manualTitle').closest('details').open = !data.title || Boolean(current?.title || current?.authors || current?.matlabReleases);
  el('formHeading').textContent = current ? 'Edit decision' : 'Record a decision';
  proofFields();
  form.hidden = Boolean(current && data.applyState !== 'applied');
  state.dirty = false;
}
function application(data) {
  const current = data.decision;
  const box = el('application');
  box.hidden = !current || data.applyState === 'applied';
  if (box.hidden) return;
  const confirmed = current.verdict === 'confirmed';
  el('appVerdict').textContent = verdicts[current.verdict] + ' · v' + data.revision + ' · ' + current.actor;
  el('appEffect').textContent = {confirmed:'Save the paper and its evidence to the archive after it passes the publication checks.',
    rejected:'Remove the DOI from the review queue. If a reviewer previously added the paper to the public archive, withdraw it.',
    deferred:'Keep the DOI in the verification queue. If a reviewer previously added the paper to the public archive, withdraw it.'}[current.verdict];
  el('appEvidence').hidden = !confirmed;
  el('appMetadata').hidden = !confirmed || !(current.title || current.authors || current.matlabReleases);
  if (!el('appMetadata').hidden) lines('appMetadataValues', [current.title, ...current.authors.split('\\n'), current.matlabReleases].filter(Boolean));
  if (confirmed) {
    lines('appQuote', [current.products.join(', '), current.quote]);
    sourceLinks('appSource', [{label:current.sourceUrl,url:current.sourceUrl}]);
  }
  const err = data.history?.find(x => x.revision === data.revision)?.applyError;
  el('appNote').textContent = [applications[data.applyState],err,state.preview ? 'Updates in this preview go to the local snapshot.' :
    'The Pages workflow in GitHub Actions processes queued updates when review processing is enabled.'].filter(Boolean).join(' · ');
  el('apply').hidden = !['none','failed'].includes(data.applyState);
  el('edit').hidden = data.applyState === 'queued';
  el('apply').textContent = data.applyState === 'failed' ? 'Retry update' : 'Queue update';
  el('refresh').hidden = data.applyState !== 'queued';
}
function showDetail(data) {
  state.detail = data;
  el('empty').hidden = true;
  el('article').hidden = false;
  const countryCodes = data.countries?.length ? data.countries : [data.country].filter(Boolean);
  const countries = countryCodes.map(code => regions.of(code)).join(' · ');
  el('meta').textContent = [countries, data.year || 'Publication year unavailable', verdicts[data.status]].join('  /  ');
  el('title').textContent = data.decision?.title || data.title || 'Title unavailable';
  el('doi').href = data.doi;
  el('doi').textContent = data.doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  lines('reviewCountries',countries ? [countries] : []);
  lines('affiliations',data.affiliations);
  const supplementary = link => ['Supplementary material','Public capsule'].includes(link.label);
  sourceLinks('links', data.links.filter(x=>x.label !== 'DOI landing page' && !supplementary(x)));
  sourceLinks('supplements', data.links.filter(supplementary));
  lines('sentences',data.sentences,true);
  lines('reason',data.holdReason ? [data.holdReason] : []);
  lines('hints',data.hints);
  renderHistory(data.history || []);
  recordForm(data);
  application(data);
  document.querySelectorAll('.candidate').forEach(btn=>btn.setAttribute('aria-current', String(btn.dataset.doi === data.doi)));
}
async function select(doi) { showDetail(await api('candidate',{doi})); }
function list() {
  const box = el('candidates');
  box.replaceChildren();
  for (const item of state.items) {
    const row = node('li'), btn = node('button', '', 'candidate');
    btn.type = 'button';
    btn.dataset.doi = item.doi;
    btn.setAttribute('aria-current', String(state.detail?.doi === item.doi));
    btn.append(node('span', (item.year ? item.year + ' · ' : '') + verdicts[item.status]), node('strong', item.title || item.doi.replace('https://doi.org/','')));
    btn.addEventListener('click', ()=>run(async()=>{ if (leave()) { await select(item.doi); message(''); } }));
    row.append(btn); box.append(row);
  }
  if (!state.items.length) box.append(node('li', 'No candidates in this list.', 'listEmpty'));
  el('prev').disabled = !state.back.length;
  el('next').disabled = !state.next;
  el('pageNo').textContent = state.totalPages
    ? 'Page ' + (state.back.length + 1) + ' of ' + state.totalPages
    : '0 papers';
}
async function page(cursor=null, preferred=null, keepDetail=false, fallbackIndex=0) {
  const country = el('country').value;
  const status = el('filter').value;
  const pending = status === 'pending';
  el('rankNote').hidden = !pending;
  el('holdReasonFilter').hidden = !pending;
  const reasons = pending ? buttons('holdReason').filter(input => input.checked).map(input => input.value) : [];
  const result = await api('candidates',{country,status,reason:reasons,cursor,limit:8});
  const counts = new Map((result.reasons || []).map(({reason, count}) => [reason || '__unrecorded__', count]));
  for (const reason of reasons) if (!counts.has(reason)) counts.set(reason, 0);
  const reasonOptions = el('holdReasonOptions');
  const existing = new Map(buttons('holdReason').map(input => [input.value, input.parentElement]));
  for (const [reason, count] of counts) {
    const label = existing.get(reason) || node('label');
    if (!label.firstChild) {
      const input = node('input');
      input.type = 'checkbox';
      input.name = 'holdReason';
      input.value = reason;
      label.append(input, node('span'));
      reasonOptions.append(label);
    }
    const name = reason === '__unrecorded__' ? 'Reason not recorded' : reason.replaceAll('_', ' ');
    label.lastChild.textContent = name + ' (' + count + ')';
    existing.delete(reason);
  }
  for (const label of existing.values()) label.remove();
  el('holdReasonSelection').textContent = reasons.length ? reasons.length + ' selected' : 'All reasons';
  if (!result.items.length && cursor && result.totalPages) {
    return page(state.back.pop(), preferred, keepDetail);
  }
  state.totalPages=result.totalPages;
  state.cursor=cursor; state.items=result.items; state.next=result.nextCursor;
  list();
  if (keepDetail) return;
  if (state.items.length) {
    await select(state.items.find(x=>x.doi===preferred)?.doi || (state.items[fallbackIndex] || state.items[0]).doi);
  } else {
    state.detail=null; state.dirty=false; el('article').hidden=true; el('empty').hidden=false;
    el('empty').textContent = 'No candidates match these filters.';
  }
}
for (const id of ['country','filter']) {
  const control = el(id);
  control.addEventListener('change', ()=>run(async()=>{
    if (!leave()) { control.value = control.dataset.saved; return; }
    for (const input of buttons('holdReason')) input.checked = false;
    state.back=[]; await page(); control.dataset.saved=control.value; message('');
  }));
}
el('holdReasonOptions').addEventListener('change', ({target}) => run(async()=>{
  if (!leave()) { target.checked = !target.checked; return; }
  const back = state.back;
  state.back = [];
  try { await page(); message(''); }
  catch (err) {
    target.checked = !target.checked;
    state.back = back;
    throw err;
  }
}));
el('prev').onclick=()=>run(async()=>{ if (leave() && state.back.length) { await page(state.back.pop()); message(''); } });
el('next').onclick=()=>run(async()=>{ if (leave() && state.next) { state.back.push(state.cursor); await page(state.next); message(''); } });
form.oninput=()=>{ state.dirty=true; proofFields(); };
form.onsubmit=e=>{
  e.preventDefault();
  const data=state.detail, verdict=form.elements.verdict.value;
  const confirmed=verdict==='confirmed';
  const body={doi:data.doi,revision:data.revision,verdict,products:confirmed ? buttons('product').filter(x=>x.checked).map(x=>x.value) : [],
    quote:confirmed ? el('quote').value.trim() : '',sourceUrl:confirmed ? el('source').value.trim() : '',memo:el('memo').value.trim(),
    title:el('manualTitle').value.trim(),authors:el('manualAuthors').value.trim(),
    matlabReleases:confirmed ? el('manualReleases').value.trim() : ''};
  if (confirmed && (!body.quote || !external(body.sourceUrl))) { message('Enter the evidence quote and its HTTP or HTTPS source URL.',true); return; }
  run(async()=>{
    const index=state.items.findIndex(x=>x.doi===data.doi);
    const following=state.items[index+1]?.doi;
    const nextCursor=state.next;
    const saved=await api('decision',{},body);
    showDetail(saved);
    if (!following && nextCursor && el('filter').value === saved.status) { state.back.push(state.cursor); await page(nextCursor); }
    else if (!following && nextCursor) await page(state.cursor,null,false,index);
    else await page(state.cursor,following);
    if (state.detail) {
      state.focusNext = el('title');
      el('title').scrollIntoView({block:'nearest'});
    }
    if (saved.applyState === 'failed') message('Decision saved. The update failed. Find the paper by decision status to retry.', true);
    else message(saved.applyState === 'applied' ? 'Decision saved and update applied.' : 'Decision saved and update queued.');
  });
};
el('apply').onclick=()=>run(async()=>{
  const data=state.detail;
  const saved=await api('apply',{}, {doi:data.doi,revision:data.revision});
  showDetail(saved); await page(state.cursor,null,true);
  if (saved.applyState === 'failed') message('The update failed. Check the reason, then edit the decision or retry the update.', true);
  else if (saved.applyState === 'applied') message(state.preview ? 'Update applied to the local snapshot.' : 'Update applied.');
  else message('Update queued.');
});
el('edit').onclick=()=>{
  el('application').hidden=true;
  form.hidden=false;
  const active=buttons('verdict').find(x=>x.checked);
  if (active) active.focus();
};
el('refresh').onclick=()=>run(async()=>{ await select(state.detail.doi); message('Update status refreshed.'); });
window.addEventListener('beforeunload',e=>{ if (state.dirty) { e.preventDefault(); e.returnValue=''; } });
run(async()=>{
  const [session,options]=await Promise.all([api('session'),api('countries')]);
  state.preview=Boolean(session.preview);
  el('environment').hidden=!state.preview;
  el('email').textContent=session.email;
  if (state.preview) el('logout').href='/review/local-logout';
  el('logout').hidden=false;
  for (const code of options.countries) el('country').append(new Option(regions.of(code),code));
  for (const id of ['country','filter']) el(id).dataset.saved=el(id).value;
  await page();
});
`;
