const $ = id => document.getElementById(id);
const esc = value => String(value || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function safeUrl(value) { try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) ? u.href : ''; } catch { return ''; } }
const csrf = document.querySelector('meta[name=csrf-token]').content;
let meta, page = 1, view = 'all', countries = new Set(), total = 0, searchVersion = 0, pageSize = 6, debounce, toastTimer;
let archivePromise;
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

function filters() { return {query:$('query').value, countries:[...countries].sort(), account:$('account').value, topic:$('topic').value, product:$('product').value, from:dateToIso('from'), to:dateToIso('to'), rolling_days:Number($('rolling-days').value), first:$('first').checked, corresponding:$('corresponding').checked, sort:$('sort').value, view}; }
function countryName(code) { return meta.countries.find(c=>c.code===code)?.name || code; }
function summary(f) {
  const values = [f.countries.length ? f.countries.map(countryName).join(', ') : 'All countries in the list', f.topic || 'All application areas'];
  if(f.product) values.push(f.product);
  if(f.account) values.push(f.account);
  if(f.query) values.push(`Search: ${f.query}`);
  if(f.from || f.to) values.push(`Publication dates: ${f.from || 'any'} to ${f.to || 'any'}`);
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
function restore(f) {
  for(const id of ['query','account','topic','product','sort']) $(id).value=typeof f[id]==='string'?f[id]:(id==='sort'?'date_desc':'');
  for(const id of ['from','to']) {$(id).value=dateToInput(f[id]); $(id).setCustomValidity('');}
  for(const id of ['first','corresponding']) $(id).checked=f[id]===true;
  $('rolling-days').value=String(f.rolling_days || 0);
  if(!$('rolling-days').value) $('rolling-days').value='0';
  countries=new Set((f.countries || []).filter(code=>meta.countries.some(c=>c.code===code)));
  setView(['recent','latest'].includes(f.view)?'recent':'all');
}
function initUniversityDashboard() {
  const university = $('dashboard-university');
  const date = $('dashboard-date');
  const year = $('dashboard-year');
  const status = $('dashboard-status');
  const results = $('dashboard-results');
  const retry = $('dashboard-retry');
  const count = new Intl.NumberFormat('en-US');
  const monthFormat = new Intl.DateTimeFormat('en-US', {month:'short', timeZone:'UTC'});
  let dashboard, requestVersion = 0;

  function openPapers(selection = {}) {
    restore({account:university.value, ...selection});
    $('country-options').querySelectorAll('input').forEach(input => {input.checked=false;});
    updateCountries();
    changed();
    $('research').scrollIntoView({behavior:'smooth', block:'start'});
    $('query').focus({preventScroll:true});
  }

  function renderMonths() {
    const records = new Map(dashboard[date.value].map(row => [row.month, row]));
    const months = Array.from({length:12}, (_, index) => {
      const key = `${year.value}-${String(index+1).padStart(2,'0')}`;
      const start = new Date(`${key}-01T00:00:00Z`);
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth()+1, 0));
      const row = records.get(key);
      return {start, end, papers:row?.papers ?? 0, earliest:row?.earliest_batch ?? 0};
    });
    const peak = Math.max(1, ...months.map(month => month.papers));
    $('dashboard-months').replaceChildren(...months.map(({start, end, papers, earliest}) => {
      const item = document.createElement('li');
      const content = document.createElement(date.value === 'published' && papers ? 'button' : 'div');
      const label = monthFormat.format(start);
      content.className = 'dashboard-month';
      content.innerHTML = `<span>${label}</span><span class="dashboard-track" aria-hidden="true"><span class="dashboard-bar"></span></span><strong>${count.format(papers)}</strong>`;
      const bar = content.querySelector('.dashboard-bar');
      bar.style.width = `${100*papers/peak}%`;
      if(earliest) {
        const batch = document.createElement('span');
        batch.className = 'dashboard-earliest';
        batch.style.width = `${100*earliest/papers}%`;
        bar.append(batch);
      }
      if(content instanceof HTMLButtonElement) {
        content.type = 'button';
        content.setAttribute('aria-label', `View ${count.format(papers)} papers published in ${label} ${year.value}`);
        content.addEventListener('click', () => openPapers({
          from:start.toISOString().slice(0,10), to:end.toISOString().slice(0,10),
        }));
      }
      item.append(content);
      return item;
    }));
    const earliest = months.reduce((total, month) => total+month.earliest, 0);
    $('dashboard-date-note').textContent = date.value === 'published'
      ? 'Select a month with papers to see the publications.'
      : earliest
        ? `The darker segment marks ${count.format(earliest)} papers in the earliest recorded batch.`
        : 'Counts are based on when PFinder first added each paper.';
  }

  function updateYears() {
    const years = [...new Set(dashboard[date.value].map(row => row.month.slice(0,4)))].reverse();
    const previous = year.value;
    year.replaceChildren(...(years.length ? years : [String(new Date().getUTCFullYear())])
      .map(value => new Option(value, value)));
    if(years.includes(previous)) year.value = previous;
    renderMonths();
  }

  function renderFields() {
    const cell = (row, product, key) => {
      const papers = row[key];
      const percent = Math.round(100*papers/row.papers);
      return papers
        ? `<button class="dashboard-product" data-product="${product}" type="button" aria-label="${esc(`View ${count.format(papers)} ${product} papers in ${row.field}`)}"><span>${percent}%</span><span class="dashboard-track" aria-hidden="true"><span class="dashboard-bar" style="width:${percent}%"></span></span></button>`
        : '<span>0%</span>';
    };
    $('dashboard-fields').innerHTML = dashboard.fields.map(row =>
      `<tr data-field="${esc(row.field)}"><th scope="row"><button class="text-button" type="button" data-product="">${esc(row.field)}</button></th><td>${count.format(row.papers)}</td><td>${cell(row,'MATLAB','matlab')}</td><td>${cell(row,'Simulink','simulink')}</td></tr>`
    ).join('');
    $('dashboard-no-fields').hidden = dashboard.fields.length > 0;
  }

  async function load() {
    const version = ++requestVersion;
    const account = university.value;
    $('dashboard-papers').disabled = !account;
    $('dashboard-rss').disabled = !account || !meta.rss_url;
    results.hidden = true;
    retry.hidden = true;
    status.hidden = !account;
    if(!account) return;
    status.textContent = 'Loading university research…';
    try {
      const response = await searchResponse('/api/university', {account, sort:'date_desc'});
      const data = await response.json();
      if(version !== requestVersion) return;
      dashboard = data;
      if(!dashboard.published.length) {
        status.textContent = 'No verified papers are available for this university.';
        return;
      }
      updateYears();
      renderFields();
      status.textContent = `${count.format(dashboard.published.reduce((total, row) => total+row.papers, 0))} verified papers`;
      results.hidden = false;
    } catch {
      if(version !== requestVersion) return;
      status.textContent = 'University statistics are temporarily unavailable.';
      retry.hidden = false;
    }
  }

  university.append(...meta.universities.map(name => new Option(name, name)));
  university.addEventListener('change', load);
  date.addEventListener('change', updateYears);
  year.addEventListener('change', renderMonths);
  retry.addEventListener('click', load);
  $('dashboard-papers').addEventListener('click', () => openPapers());
  $('dashboard-rss').addEventListener('click', () => {
    updateRss({account:university.value, countries:[], view:'all'});
    $('rss-dialog').showModal();
  });
  $('dashboard-fields').addEventListener('click', event => {
    const button = event.target.closest('button[data-product]');
    if(button) openPapers({topic:button.closest('tr').dataset.field, product:button.dataset.product});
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
