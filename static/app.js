const $ = id => document.getElementById(id);
const esc = value => String(value || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function safeUrl(value) { try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) ? u.href : ''; } catch { return ''; } }
const csrf = document.querySelector('meta[name=csrf-token]').content;
let meta, page = 1, view = 'all', countries = new Set(), total = 0, searchVersion = 0, pageSize = 6, debounce, toastTimer;
let archivePromise;
let discoveryWindow = {};
async function archive() {
  if(!archivePromise) archivePromise=fetch('data/papers.json',{cache:'no-cache'}).then(async response=>{
    if(!response.ok) throw new Error('The paper archive could not be loaded. Please try again.');
    return response.json();
  });
  return archivePromise;
}
const {matching, recentPublicationWindow, csvLines} = globalThis.PFinderFilters;
const searchWorker = 'https://pfinder-d1-preview.angeloyeo.workers.dev';

async function searchResponse(path, filters, page) {
  const {sort, ...selection} = filters;
  const url = new URL(path, searchWorker);
  url.searchParams.set('filters', JSON.stringify(selection));
  url.searchParams.set('sort', sort);
  url.searchParams.set('revision', meta.source_revision);
  if(page !== undefined) url.searchParams.set('page', String(page));
  const response = await fetch(url, {signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw new Error('Search service unavailable.');
  return response;
}

async function searchPapers(filters, requestedPage) {
  try {
    const response = await searchResponse('/api/papers', filters, requestedPage);
    return await response.json();
  } catch {
    const rows = matching((await archive()).papers, filters);
    return {total:rows.length, page:requestedPage, page_size:6,
      papers:rows.slice((requestedPage-1)*6, requestedPage*6)};
  }
}

async function searchMetadata() {
  try {
    const response = await fetch('data/metadata.json', {cache:'no-cache'});
    if(!response.ok) throw new Error('Search metadata unavailable.');
    return await response.json();
  } catch {
    return (await archive()).metadata;
  }
}

async function exportPapers(filters) {
  try {
    const response = await searchResponse('/api/export.csv', filters);
    return await response.blob();
  } catch {
    const rows = matching((await archive()).papers, filters);
    return new Blob([...csvLines(rows)], {type:'text/csv;charset=utf-8'});
  }
}

function toast(message) { $('toast').textContent = message; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer=setTimeout(()=>$('toast').classList.remove('show'),5000); }
function dateToIso(id) {
  const input=$(id), value=input.value.trim();
  input.setCustomValidity('');
  if(!value) return '';
  const match=/^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  if(match) {
    const [,month,day,year]=match;
    const iso=`${year}-${month}-${day}`;
    const date=new Date(iso+'T00:00:00Z');
    if(Number(year)>=1000 && !Number.isNaN(date.getTime()) && date.toISOString().slice(0,10)===iso) return iso;
  }
  input.setCustomValidity('Enter a valid date as MM/DD/YYYY.');
  throw new Error('Enter a valid publication date as MM/DD/YYYY.');
}
function dateToInput(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value || '')?`${value.slice(5,7)}/${value.slice(8,10)}/${value.slice(0,4)}`:'';
}
function formatDate(value) {
  if(!value) return '';
  return new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'UTC'}).format(new Date(value+'T00:00:00Z'));
}

function filters() { return {...discoveryWindow, query:$('query').value, countries:[...countries].sort(), account:$('account').value, topic:$('topic').value, product:$('product').value, from:dateToIso('from'), to:dateToIso('to'), rolling_days:Number($('rolling-days').value), first:$('first').checked, corresponding:$('corresponding').checked, sort:$('sort').value, view}; }
function countryName(code) { return meta.countries.find(c=>c.code===code)?.name || code; }
function summary(f) {
  const values = [f.countries.length ? f.countries.map(countryName).join(', ') : 'All countries in the list', f.topic || 'All application areas'];
  if(f.product) values.push(f.product);
  if(f.account) values.push(f.account);
  if(f.query) values.push(`Search: ${f.query}`);
  if(f.from || f.to) values.push(`Publication dates: ${f.from || 'any'} to ${f.to || 'any'}`);
  if(f.discovered_from || f.discovered_to) values.push(`Discovered ${f.discovered_from || 'any'} to ${f.discovered_to || 'any'}`);
  if(f.rolling_days) values.push(`Rolling publication window: last ${f.rolling_days} days`);
  if(f.first) values.push('First author in selected countries');
  if(f.corresponding) values.push('Corresponding author in selected countries');
  values.push(f.view==='recent' ? 'Published in the last 3 months' : 'All verified papers');
  return values.join(' · ');
}
function updateUniversities() {
  const select=$('account'), previous=select.value;
  const names=meta.universities.filter(name=>!countries.size ||
    (meta.university_countries?.[name] || []).some(country=>countries.has(country)));
  select.innerHTML='<option value="">'+(names.length?'All universities':'No universities in selected countries')+'</option>'+names.map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('');
  select.value=names.includes(previous)?previous:'';
  select.disabled=names.length===0;
}
function updateCountries() {
  updateUniversities();
  $('country-summary').innerHTML = `${esc(countries.size ? `${countries.size} ${countries.size===1?'country':'countries'} selected` : 'All countries in the list')} <span>⌄</span>`;
  $('selected-country-chips').innerHTML = [...countries].sort().map(code=>`<button type="button" data-code="${code}" aria-label="Remove ${esc(countryName(code))}">${esc(countryName(code))} ×</button>`).join('');
  $('selected-country-chips').querySelectorAll('button').forEach(button=>button.addEventListener('click',()=>{countries.delete(button.dataset.code); const input=$('country-options').querySelector(`[value=${button.dataset.code}]`); if(input) input.checked=false; updateCountries(); changed();}));
}
function contactBlock(row) {
  const contacts=row.corresponding_authors || [];
  const names=[...new Set([...(row.corresponding_names || []),...contacts.map(c=>c.name).filter(Boolean)])];
  if(!names.length) return '<div class="correspondence"><h3>Corresponding author</h3><div class="contact"><span class="unavailable">Name and email have not been verified in accessible sources.</span></div></div>';
  const lines=names.map(name=>{
    const owned=contacts.filter(c=>c.name===name && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(c.email));
    if(!owned.length) return `<div class="contact"><strong>${esc(name)}</strong><span class="unavailable">Email not verified in accessible sources</span></div>`;
    return owned.map(c=>{const source=safeUrl(c.source_url); return `<div class="contact"><strong>${esc(name)}</strong><a href="mailto:${encodeURIComponent(c.email)}">${esc(c.email)}</a>${source?`<a class="contact-source" href="${esc(source)}" target="_blank" rel="noopener noreferrer">Email source ↗</a>`:''}</div>`;}).join('');
  }).join('');
  return `<div class="correspondence"><h3>Corresponding ${names.length>1?'authors':'author'}</h3>${lines}</div>`;
}
function card(row, index) {
  const doi=safeUrl(row.doi);
  const evidence=(row.evidence_urls || []).map(safeUrl).filter(Boolean);
  const correspondence=contactBlock(row);
  return `<article class="paper"><div class="paper-top"><div><h2 class="paper-title">${doi?`<a href="${esc(doi)}" target="_blank" rel="noopener noreferrer">${esc(row.title)}</a>`:esc(row.title)}</h2><div class="paper-meta">${esc(formatDate(row.publication_date))} · ${esc(row.journal)}</div></div><span class="paper-number">${String(index).padStart(2,'0')}</span></div><div class="paper-chips">${(row.products || []).map(p=>`<span class="chip product">${esc(p)}</span>`).join('')}${(row.fields || []).map(p=>`<span class="chip">${esc(p)}</span>`).join('')}${(row.countries || []).map(p=>`<span class="chip">${esc(countryName(p))}</span>`).join('')}</div><div class="universities">${esc((row.universities || []).join(' · '))}</div><p class="authors">${esc((row.authors || []).join(', '))}</p>${correspondence}<blockquote class="quote"><span class="quote-label">VERIFIED USAGE CONTEXT</span>${esc(row.quotes)}</blockquote><div class="paper-links">${doi?`<a href="${esc(doi)}" target="_blank" rel="noopener noreferrer">Read paper ↗</a>`:''}${evidence.length?`<a href="${esc(evidence[0])}" target="_blank" rel="noopener noreferrer">View evidence ↗</a>`:''}<span class="verified">✓ Full-text usage verified</span></div><details><summary>Affiliations & verification details</summary><p>${esc(row.affiliations)}<br><br>Checked: ${esc(row.checked_date)} · ${esc(row.source)}<br>First-author university countries: ${esc((row.first_author_countries || []).map(countryName).join(', ') || 'Not established')}<br>Corresponding-author university countries: ${esc((row.corresponding_author_countries || []).map(countryName).join(', ') || 'Not established')}</p></details></article>`;
}
async function search() {
  const version=++searchVersion;
  $('search-error').hidden=true;
  $('result-count').textContent='Finding papers…';
  try {
    const f=filters();
    if(f.from && f.to && f.from>f.to) throw new Error('Publication date from must be on or before publication date to.');
    const result=await searchPapers(f,page);
    if(version!==searchVersion) return;
    total=result.total; pageSize=result.page_size;
    updateRss(f);
    $('hero-query').value=f.query;
    $('papers').innerHTML=result.papers.map((row,i)=>card(row,(page-1)*pageSize+i+1)).join('');
    $('empty').hidden=total>0;
    $('result-count').textContent=`${total.toLocaleString()} ${total===1?'paper':'papers'} in this view`;
    $('view-description').textContent=view==='recent'?'Published '+formatDate(recentPublicationWindow().from)+' to '+formatDate(recentPublicationWindow().to):'Verified use in accessible full text';
    $('page-info').textContent=`Page ${page} of ${Math.max(1,Math.ceil(total/pageSize))}`;
    $('previous').disabled=page<=1;
    $('next').disabled=page*pageSize>=total;
    try {sessionStorage.setItem('pfinder-filters',JSON.stringify(f));} catch {}
  } catch(error) {
    if(version!==searchVersion) return;
    $('rss-updates').disabled=true;
    $('search-error').textContent=error.message;
    $('search-error').hidden=false;
    $('result-count').textContent='Search could not be completed';
    $('papers').innerHTML=''; $('empty').hidden=true;
  }
}
function updateRss(f) {
  if(f.from && f.to && f.from>f.to) throw new Error('Publication date from must be on or before publication date to.');
  $('rss-updates').disabled=!meta.rss_url;
  if(!meta.rss_url) return;
  const {sort, ...subscription}=f;
  const url=new URL('/feed',meta.rss_url);
  url.searchParams.set('filters',JSON.stringify(subscription));
  $('rss-url').value=url.href;
  $('rss-summary').textContent=summary(f);
  $('rss-open').href=url.href;
  $('rss-date-note').hidden=!f.to;
}
function changed() { page=1; clearTimeout(debounce); debounce=setTimeout(search,200); }
function setView(value) {
  view=value;
  document.querySelectorAll('.tab').forEach(button=>{button.classList.toggle('active',button.dataset.view===view); button.setAttribute('aria-selected',String(button.dataset.view===view));});
}
function setDiscoveryWindow(from, to) {
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
  from = valid(from) ? from : '';
  to = valid(to) ? to : '';
  discoveryWindow = {};
  if(from) discoveryWindow.discovered_from = from;
  if(to) discoveryWindow.discovered_to = to;
  $('discovery-filter').hidden = !from && !to;
  $('discovery-filter-label').textContent = `PFinder discovery dates · ${formatDate(from) || 'Any date'} to ${formatDate(to) || 'Any date'}`;
}
function restore(f) {
  setDiscoveryWindow(f.discovered_from, f.discovered_to);
  for(const id of ['query','account','topic','product','sort']) $(id).value=typeof f[id]==='string'?f[id]:(id==='sort'?'date_desc':'');
  for(const id of ['from','to']) {$(id).value=dateToInput(f[id]); $(id).setCustomValidity('');}
  for(const id of ['first','corresponding']) $(id).checked=f[id]===true;
  $('rolling-days').value=String(f.rolling_days || 0);
  if(!$('rolling-days').value) $('rolling-days').value='0';
  countries=new Set((f.countries || []).filter(code=>meta.countries.some(c=>c.code===code)));
  setView(['recent','latest'].includes(f.view)?'recent':'all');
}
function initUniversityDashboard() {
  const country = $('dashboard-country');
  const university = $('dashboard-university');
  const period = $('dashboard-period');
  const status = $('dashboard-status');
  const results = $('dashboard-results');
  const monthList = $('dashboard-months');
  const fieldList = $('dashboard-fields');
  const metrics = $('dashboard-metrics');
  const retry = $('dashboard-retry');
  const count = new Intl.NumberFormat('en-US');
  const shortMonth = new Intl.DateTimeFormat('en-US', {month:'short',timeZone:'UTC'});
  const fullMonth = new Intl.DateTimeFormat('en-US', {month:'long',year:'numeric',timeZone:'UTC'});
  const products = {papers:'',matlab:'MATLAB',simulink:'Simulink'};
  let dashboard, requestVersion = 0, selectedInterval = '', selectedField = '', metric = 'papers';
  let activeMonths = [];
  const listedCountries = new Set(meta.countries.map(item => item.code));
  const universityCountries = name => (meta.university_countries?.[name] || []).filter(code => listedCountries.has(code));

  const monthKey = date => date.toISOString().slice(0,7);
  const monthDate = key => new Date(key + '-01T00:00:00Z');
  const monthOffset = (date, offset) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth()+offset, 1));
  function currentMonths() {
    if(period.value === 'all') {
      const first = dashboard.published[0]?.month;
      const last = dashboard.published.at(-1)?.month;
      if(!first) return [monthKey(new Date())];
      const months = [];
      for(let month = monthDate(first); monthKey(month) <= last; month = monthOffset(month,1)) {
        months.push(monthKey(month));
      }
      return months;
    }
    if(period.value.startsWith('year-')) {
      const first = monthDate(period.value.slice(5) + '-01');
      return Array.from({length:12}, (_, index) => monthKey(monthOffset(first,index)));
    }
    const current = new Date();
    const length = Number(period.value);
    return Array.from({length}, (_, index) => monthKey(monthOffset(current,index-length+1)));
  }

  function refillUniversityOptions() {
    const names = meta.universities.filter(name => {
      const codes = universityCountries(name);
      return country.value === 'other' ? !codes.length : codes.includes(country.value);
    });
    const placeholder = !country.value ? 'Choose a country first'
      : country.value === 'other' ? 'Select a university' : 'All universities';
    university.replaceChildren(new Option(placeholder,''),
      ...names.map(name => new Option(name,name)));
    university.disabled = !names.length;
    load();
  }

  function updatePeriods() {
    const previous = period.value;
    const years = [...new Set(dashboard.published.map(row => row.month.slice(0,4)))].reverse();
    period.replaceChildren(new Option('All time','all'), ...[12,6,3].map(length => new Option(`Last ${length} months`,length)),
      ...years.map(year => new Option(year,`year-${year}`)));
    if([...period.options].some(option => option.value === previous)) period.value = previous;
  }

  function scope() {
    const code = country.value;
    return {account:university.value,countries:listedCountries.has(code) ? [code] : []};
  }

  function openPapers() {
    const from = activeMonths[0] + '-01';
    const end = monthOffset(monthDate(activeMonths.at(-1)),1);
    end.setUTCDate(0);
    const to = end.toISOString().slice(0,10);
    const {account, countries:selection} = scope();
    const dates = period.value === 'all' && !selectedInterval ? {} : {from,to};
    restore({countries:selection, topic:selectedField, product:products[metric], ...dates});
    $('country-options').querySelectorAll('input').forEach(input => {input.checked=countries.has(input.value);});
    updateCountries();
    $('account').value = account;
    changed();
    $('research').scrollIntoView({behavior:'smooth',block:'start'});
    $('query').focus({preventScroll:true});
  }

  function chartIntervals(months) {
    if(months.length <= 12) {
      return months.map(key => ({
        key, months:[key], label:shortMonth.format(monthDate(key)), description:fullMonth.format(monthDate(key)),
      }));
    }
    const byYear = new Map();
    for(const month of months) {
      const year = month.slice(0,4);
      if(!byYear.has(year)) byYear.set(year,[]);
      byYear.get(year).push(month);
    }
    return [...byYear].map(([year, keys]) => ({key:year,months:keys,label:year,description:year}));
  }

  function renderTrend(intervals, rows) {
    const bars = intervals.map(interval => ({
      ...interval, papers:interval.months.reduce((total,key) => total+(rows.get(key)?.papers || 0),0),
    }));
    const peak = Math.max(1, ...bars.map(bar => bar.papers));
    const step = 10 ** Math.floor(Math.log10(peak/4));
    const tick = Math.max(1, Math.ceil(peak/(4*step))*step);
    const ceiling = 4*tick;
    $('dashboard-axis').innerHTML = [4,3,2,1,0].map(unit => `<span>${count.format(unit*tick)}</span>`).join('');
    monthList.style.setProperty('--months',bars.length);
    monthList.replaceChildren(...bars.map(({key, label, description, papers}) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'dashboard-column';
      button.dataset.interval = key;
      button.setAttribute('aria-pressed',String(selectedInterval === key));
      button.setAttribute('aria-label',`${description}, ${count.format(papers)} papers`);
      button.innerHTML = `<span class="dashboard-column-track"><span class="dashboard-column-bar" style="height:${100*papers/ceiling}%"></span><span class="dashboard-chart-tooltip" aria-hidden="true">${count.format(papers)}</span></span><span class="dashboard-month-label" aria-hidden="true">${label}</span>`;
      item.append(button);
      return item;
    }));
    $('dashboard-clear-month').hidden = !selectedInterval;
    const selected = intervals.find(interval => interval.key === selectedInterval);
    const unit = intervals[0].key.length === 4 ? 'year' : 'month';
    $('dashboard-date-note').textContent = selected
      ? `${selected.description} selected. Choose another bar to change the ${unit}.`
      : `Select a ${unit} to narrow the field breakdown.`;
  }

  function renderFields(fields) {
    const visible = fields.filter(row => row[metric] > 0)
      .sort((a,b) => b[metric]-a[metric] || a.field.localeCompare(b.field));
    if(!visible.some(row => row.field === selectedField)) selectedField = '';
    const selected = visible.find(row => row.field === selectedField);
    const peak = visible[0]?.[metric] || 1;
    fieldList.innerHTML = visible.map(row => `<li><button type="button" class="dashboard-field" data-field="${esc(row.field)}" aria-pressed="${row === selected}"><span>${esc(row.field)}</span><strong>${count.format(row[metric])}</strong><span class="dashboard-field-track" aria-hidden="true"><span style="width:${100*row[metric]/peak}%"></span></span></button></li>`).join('');
    const percent = (n, denominator) => Math.round(100*n/denominator);
    $('dashboard-field-note').textContent = selected
      ? `${selected.field} · ${count.format(selected.papers)} papers. MATLAB ${count.format(selected.matlab)} (${percent(selected.matlab,selected.papers)}%) · Simulink ${count.format(selected.simulink)} (${percent(selected.simulink,selected.papers)}%). Papers can use both products.`
      : visible.length ? 'Select a field to see product shares and narrow the paper list.'
        : 'No papers match this period and product.';
  }

  function render() {
    const months = currentMonths();
    const intervals = chartIntervals(months);
    activeMonths = intervals.find(interval => interval.key === selectedInterval)?.months || months;
    const rows = new Map(dashboard.published.map(row => [row.month,row]));
    const active = new Set(activeMonths);
    const fields = new Map();
    for(const row of dashboard.field_months.published) {
      if(!active.has(row.month)) continue;
      const total = fields.get(row.field) || {field:row.field,papers:0,matlab:0,simulink:0};
      for(const key of Object.keys(products)) total[key] += row[key];
      fields.set(row.field,total);
    }
    const paperCount = activeMonths.reduce((total,key) => total+(rows.get(key)?.papers || 0),0);
    $('dashboard-paper-count').textContent = count.format(paperCount);
    $('dashboard-field-count').textContent = count.format(fields.size);
    const from = fullMonth.format(monthDate(activeMonths[0]));
    const to = fullMonth.format(monthDate(activeMonths.at(-1)));
    $('dashboard-period-label').textContent = from === to ? from : `${from} – ${to}`;
    $('dashboard-papers').disabled = !paperCount;
    renderTrend(intervals,rows);
    renderFields([...fields.values()]);
  }

  function clearSelection() {
    selectedInterval = selectedField = '';
  }

  async function load() {
    const version = ++requestVersion;
    const selection = scope();
    const ready = selection.account || selection.countries.length;
    results.hidden = retry.hidden = period.disabled = true;
    $('dashboard-rss').disabled = !ready || !meta.rss_url;
    status.hidden = false;
    status.textContent = ready ? 'Loading research activity…'
      : country.value === 'other' ? 'Choose a university to see its research activity.'
        : 'Choose a country to see research activity across its universities.';
    if(!ready) return;
    try {
      const response = await searchResponse('/api/university', {...selection,sort:'date_desc'});
      const data = await response.json();
      if(version !== requestVersion) return;
      dashboard = data;
      clearSelection();
      updatePeriods();
      render();
      results.hidden = period.disabled = false;
      status.hidden = true;
    } catch {
      if(version !== requestVersion) return;
      status.textContent = 'University statistics are temporarily unavailable.';
      retry.hidden = false;
    }
  }

  const availableCountries = new Set(meta.universities.flatMap(universityCountries));
  country.append(...meta.countries.filter(item => availableCountries.has(item.code)).map(item => new Option(item.name,item.code)));
  if(meta.universities.some(name => !universityCountries(name).length)) country.add(new Option('Other affiliations','other'));
  country.addEventListener('change',refillUniversityOptions);
  university.addEventListener('change',load);
  period.addEventListener('change',() => {clearSelection(); render();});
  retry.addEventListener('click',load);
  $('dashboard-clear-month').addEventListener('click',() => {clearSelection(); render(); monthList.querySelector('button').focus();});
  $('dashboard-papers').addEventListener('click',openPapers);
  $('dashboard-rss').addEventListener('click',() => {
    updateRss({...scope(),view:'all'});
    $('rss-dialog').showModal();
  });
  monthList.addEventListener('click',event => {
    const button = event.target.closest('[data-interval]');
    if(!button) return;
    selectedInterval = selectedInterval === button.dataset.interval ? '' : button.dataset.interval;
    selectedField = '';
    render();
    monthList.querySelector(`[data-interval="${button.dataset.interval}"]`).focus({preventScroll:true});
  });
  metrics.addEventListener('click',event => {
    const button = event.target.closest('[data-metric]');
    if(!button) return;
    metric = button.dataset.metric;
    metrics.querySelectorAll('button').forEach(item => item.setAttribute('aria-pressed',String(item === button)));
    render();
  });
  fieldList.addEventListener('click',event => {
    const button = event.target.closest('[data-field]');
    if(!button) return;
    selectedField = selectedField === button.dataset.field ? '' : button.dataset.field;
    render();
    [...fieldList.querySelectorAll('button')].find(item => item.dataset.field === button.dataset.field)?.focus({preventScroll:true});
  });

}

async function init() {
  let restored={};
  try {
    const previous=new URLSearchParams(location.search).get('filters');
    restored=JSON.parse(previous || sessionStorage.getItem('pfinder-filters') || '{}');
    if(!restored || typeof restored!=='object' || Array.isArray(restored)) restored={};
  } catch {}
  history.replaceState(null,'',location.pathname);
  document.querySelectorAll('a[href^="#"]').forEach(link=>link.addEventListener('click',event=>{
    const target=document.getElementById(link.getAttribute('href').slice(1));
    if(target) {event.preventDefault(); target.scrollIntoView({behavior:'smooth'});}
  }));
  meta=await searchMetadata();
  const completed=new Date(meta.collection?.completed_at || '');
  $('last-refreshed').textContent=Number.isNaN(completed.getTime())?'Last refreshed: not available.':'Last refreshed: '+new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Seoul',year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true}).format(completed)+' KST';
  $('archive-date-coverage').textContent=meta.archive_publication_start?'Verified papers published: '+formatDate(meta.archive_publication_start)+' to '+formatDate(meta.archive_publication_end):'No verified publication dates available.';
  $('coverage-note').textContent='Search countries: '+meta.countries.map(c=>c.name).join(', ')+'. Verified archive coverage: '+(meta.coverage.map(countryName).join(', ') || 'awaiting collection')+'.';
  $('topic').innerHTML += meta.fields.map(v=>`<option>${esc(v)}</option>`).join('');
  $('account').innerHTML += meta.universities.map(v=>`<option>${esc(v)}</option>`).join('');
  restore(restored);
  $('country-options').innerHTML=meta.countries.map(c=>`<label class="country-option"><input type="checkbox" value="${c.code}" ${countries.has(c.code)?'checked':''}><span>${esc(c.name)}</span></label>`).join('');
  $('country-options').querySelectorAll('input').forEach(input=>input.addEventListener('change',()=>{input.checked?countries.add(input.value):countries.delete(input.value); updateCountries(); changed();}));
  updateCountries();
  initUniversityDashboard();
  const countryPicker=$('country-picker');
  document.addEventListener('pointerdown',event=>{
    if(countryPicker.open && !countryPicker.contains(event.target)) countryPicker.open=false;
  });
  document.addEventListener('keydown',event=>{
    if(event.key==='Escape' && countryPicker.open) {
      const focusInside=countryPicker.contains(document.activeElement);
      countryPicker.open=false;
      if(focusInside) $('country-summary').focus();
    }
  });
  $('country-search').addEventListener('input',()=>{const text=$('country-search').value.toLowerCase(); $('country-options').querySelectorAll('label').forEach(label=>label.hidden=!label.textContent.toLowerCase().includes(text) && !label.querySelector('input').value.toLowerCase().includes(text));});
  $('clear-countries').addEventListener('click',()=>{countries.clear(); $('country-options').querySelectorAll('input').forEach(input=>input.checked=false); updateCountries(); changed();});
  document.querySelectorAll('.tab').forEach(button=>{button.addEventListener('click',()=>{setView(button.dataset.view); changed();}); button.addEventListener('keydown',event=>{if(['ArrowLeft','ArrowRight'].includes(event.key)){event.preventDefault(); setView(view==='all'?'recent':'all'); document.querySelector(`.tab[data-view=${view}]`).focus(); changed();}});});
  for(const id of ['query','account','topic','product','from','to','sort','rolling-days','first','corresponding']) $(id).addEventListener(id==='query'?'input':'change',changed);
  $('reset').addEventListener('click',()=>{restore({sort:'date_desc'}); $('country-options').querySelectorAll('input').forEach(input=>input.checked=false); updateCountries(); changed();});
  $('previous').addEventListener('click',()=>{page--; search();});
  $('next').addEventListener('click',()=>{page++; search();});
  $('export').addEventListener('click',async()=>{
    $('export').disabled=true;
    try {
      const url=URL.createObjectURL(await exportPapers(filters()));
      const a=document.createElement('a'); a.href=url; a.download='pfinder-papers.csv'; document.body.append(a); a.click(); a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    } catch(error) {toast(error.message);} finally {$('export').disabled=false;}

  });
  $('rss-updates').addEventListener('click',()=>{
    try {updateRss(filters()); $('rss-dialog').showModal();} catch(error) {toast(error.message);}
  });
  $('rss-close').addEventListener('click',()=>$('rss-dialog').close());
  $('rss-copy').addEventListener('click',async()=>{
    try {await navigator.clipboard.writeText($('rss-url').value); toast('RSS subscription URL copied.');}
    catch { $('rss-url').focus(); $('rss-url').select(); toast('Select and copy the subscription URL.'); }
  });
  $('hero-search').addEventListener('submit', event=>{
    event.preventDefault();
    $('query').value=$('hero-query').value;
    page=1; clearTimeout(debounce); search();
    $('research').scrollIntoView({behavior:'smooth',block:'start'});
  });
  document.querySelectorAll('[data-action]').forEach(button=>button.addEventListener('click',()=>$('export').click()));
  await search();
}
init().catch(error=>{
  $('archive-date-coverage').textContent='Publication dates could not be loaded.';
  $('last-refreshed').textContent='Last refresh time could not be loaded.';
  $('result-count').textContent='Research is temporarily unavailable';
  $('search-error').textContent=error.message; $('search-error').hidden=false;
});
