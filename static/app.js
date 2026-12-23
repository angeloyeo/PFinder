const $ = id => document.getElementById(id);
const esc = value => String(value || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function safeUrl(value) { try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) ? u.href : ''; } catch { return ''; } }
const csrf = document.querySelector('meta[name=csrf-token]').content;
let meta, page = 1, view = 'all', total = 0, searchVersion = 0, pageSize = 6, debounce, toastTimer;
let archivePromise;
let discoveryWindow = {};
let paperScope;
let researcherPaperScope;
async function archive() {
  if(!archivePromise) archivePromise=fetch('data/papers.json',{cache:'no-cache'}).then(async response=>{
    if(!response.ok) throw new Error('The paper archive could not be loaded. Please try again.');
    return response.json();
  }).catch(error => { archivePromise = undefined; throw error; });
  return archivePromise;
}
const {matching, recentPublicationWindow, publicationWindow, semanticConstraints, csvLines} = globalThis.PFinderFilters;
let semanticQuery = '', semanticRequest;
const searchWorker = 'https://pfinder-d1-preview.angeloyeo.workers.dev';
const localPreview = ['localhost','127.0.0.1','[::1]'].includes(location.hostname);

async function searchResponse(path, filters, page) {
  if (localPreview || archivePromise) throw new Error('Use the local archive for preview.');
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
  if (semanticQuery) {
    const rows = await semanticPapers(filters);
    return {total:rows.length, page:requestedPage, page_size:6,
      papers:rows.slice((requestedPage-1)*6, requestedPage*6)};
  }
  if (filters.researcherGroup) {
    const rows = await matchingResearcherPapers(filters);
    return {total:rows.length, page:requestedPage, page_size:6,
      papers:rows.slice((requestedPage-1)*6, requestedPage*6)};
  }
  const {sort, view, ...selection} = filters;
  if (requestedPage === 1 && sort === 'date_desc' && view === 'all' && meta.first_page &&
      Object.values(selection).every(value => !value || (Array.isArray(value) && value.length === 0))) {
    return {total:meta.total, page:1, page_size:6, papers:meta.first_page};
  }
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
  if (semanticQuery) {
    return new Blob([...csvLines(await semanticPapers(semanticConstraints(filters,meta.countries)))], {type:'text/csv;charset=utf-8'});
  }
  if (filters.researcherGroup) {
    return new Blob([...csvLines(await matchingResearcherPapers(filters))], {type:'text/csv;charset=utf-8'});
  }
  try {
    const response = await searchResponse('/api/export.csv', filters);
    return await response.blob();
  } catch {
    const rows = matching((await archive()).papers, filters);
    return new Blob([...csvLines(rows)], {type:'text/csv;charset=utf-8'});
  }
}

async function semanticPapers(filters) {
  if (localPreview) throw new Error('Natural language search is available on the published PFinder site.');
  if (filters.conflicts?.length) {
    throw new Error(`Your search conflicts with the selected ${filters.conflicts.join(' and ')} filter. Change the filter in Prospect your account or edit your search.`);
  }
  const {papers} = await archive();
  const selection = {...filters, query:''};
  const rows = filters.researcherGroup
    ? await matchingResearcherPapers(selection)
    : matching(papers, selection);
  if (!rows.length) return [];
  const eligible = new Map(rows.map(row=>[row.doi.toLowerCase(),row]));
  const countrySets = filters.countries.length
    ? [...new Set(rows.map(row=>[...row.countries].sort().join(',')))].sort()
    : [];
  const body = JSON.stringify({query:filters.query, product:filters.product,
    ...publicationWindow(filters), countrySets:countrySets.length <= 512 && JSON.stringify(countrySets).length <= 9000
      ? countrySets : []});
  if (semanticRequest?.body !== body) {
    const promise = fetch(new URL('/search',meta.semantic_url), {
      method:'POST', headers:{'Content-Type':'application/json'}, body,
      signal:AbortSignal.timeout(15000),
    }).then(async response=>{
      const result = await response.json();
      if (!response.ok || !Array.isArray(result.matches)) {
        throw new Error(result.error || 'Natural language search is temporarily unavailable.');
      }
      return result.matches;
    }).catch(error=>{
      if (semanticRequest?.promise === promise) semanticRequest = undefined;
      throw error;
    });
    semanticRequest = {body,promise};
  }
  const matches = await semanticRequest.promise;
  return [...new Set(matches)].filter(doi=>eligible.has(doi)).map(doi=>eligible.get(doi));
}

async function matchingResearcherPapers(filters) {
  const {account,unclassified,dois} = filters.researcherGroup;
  const rows = (await archive()).papers.filter(row =>
    (!account || row.universities.includes(account)) &&
    (!unclassified || !row.fields.length) &&
    (!dois || dois.has(row.doi.toLowerCase())));
  return matching(rows,filters);
}

function toast(message) { $('toast').textContent = message; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer=setTimeout(()=>$('toast').classList.remove('show'),5000); }
function formatDate(value) {
  if(!value) return '';
  return new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'UTC'}).format(new Date(value+'T00:00:00Z'));
}

function filters() {
  return {...paperScope, ...discoveryWindow, researcherGroup:researcherPaperScope, query:$('semantic-mode').checked ? semanticQuery : $('query').value, first:$('first').checked,
    corresponding:$('corresponding').checked, sort:$('sort').value, view};
}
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
  values.push(f.view==='recent' ? 'Published in the last 3 months' : 'All archived papers');
  return values.join(' · ');
}
function contactBlock(row) {
  const contacts=row.corresponding_authors || [];
  const names=[...new Set([...(row.corresponding_names || []),...contacts.map(c=>c.name).filter(Boolean)])];
  if(!names.length) return '<div class="correspondence"><h3>Corresponding author</h3><div class="contact"><span class="unavailable">No corresponding-author contact details available in the archived sources.</span></div></div>';
  const lines=names.map(name=>{
    const owned=contacts.filter(c=>c.name===name && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(c.email));
    if(!owned.length) return `<div class="contact"><strong>${esc(name)}</strong><span class="unavailable">No email available in the archived sources</span></div>`;
    return owned.map(c=>{const source=safeUrl(c.source_url); return `<div class="contact"><strong>${esc(name)}</strong><a href="mailto:${encodeURIComponent(c.email)}">${esc(c.email)}</a>${source?`<a class="contact-source" href="${esc(source)}" target="_blank" rel="noopener noreferrer">Email source ↗</a>`:''}</div>`;}).join('');
  }).join('');
  return `<div class="correspondence"><h3>Corresponding ${names.length>1?'authors':'author'}</h3>${lines}</div>`;
}
function card(row, index) {
  const doi=safeUrl(row.doi);
  const evidence=(row.evidence_urls || []).map(safeUrl).filter(Boolean);
  const correspondence=contactBlock(row);
  return `<article class="paper"><div class="paper-top"><div><h2 class="paper-title">${doi?`<a href="${esc(doi)}" target="_blank" rel="noopener noreferrer">${esc(row.title)}</a>`:esc(row.title)}</h2><div class="paper-meta">${esc(formatDate(row.publication_date))} · ${esc(row.journal)}</div></div><span class="paper-number">${String(index).padStart(2,'0')}</span></div><div class="paper-chips">${(row.products || []).map(p=>`<span class="chip product">${esc(p)}</span>`).join('')}${(row.fields || []).map(p=>`<span class="chip">${esc(p)}</span>`).join('')}${(row.countries || []).map(p=>`<span class="chip">${esc(countryName(p))}</span>`).join('')}</div><div class="universities">${esc((row.universities || []).join(' · '))}</div><p class="authors">${esc((row.authors || []).join(', '))}</p>${correspondence}<blockquote class="quote"><span class="quote-label">MATLAB OR SIMULINK MENTION</span>${esc(row.quotes)}</blockquote><div class="paper-links">${doi?`<a href="${esc(doi)}" target="_blank" rel="noopener noreferrer">Read paper ↗</a>`:''}${evidence.length?`<a href="${esc(evidence[0])}" target="_blank" rel="noopener noreferrer">View source excerpt ↗</a>`:''}</div><details><summary>Affiliations & source details</summary><p>${esc(row.affiliations)}<br><br>Source accessed: ${esc(row.checked_date)} · ${esc(row.source)}<br>First-author university countries: ${esc((row.first_author_countries || []).map(countryName).join(', ') || 'Not established')}<br>Corresponding-author university countries: ${esc((row.corresponding_author_countries || []).map(countryName).join(', ') || 'Not established')}</p></details></article>`;
}
function showAppliedFilters(f, selection) {
  const inferred = [
    ...(!f.countries.length ? selection.countries.map(code=>`Country · ${countryName(code)}`) : []),
    !f.product && selection.product ? `Product · ${selection.product}` : '',
  ].filter(Boolean);
  const labels = [
    ...f.countries.map(countryName), f.account, f.topic, f.product, f.researcherGroup?.label,
    f.from && f.to ? `Published ${formatDate(f.from)} to ${formatDate(f.to)}`
      : f.from ? `Published from ${formatDate(f.from)}` : f.to ? `Published through ${formatDate(f.to)}` : '',
    f.rolling_days ? `Last ${f.rolling_days} days` : '',
    f.first ? 'First author' : '',
    f.corresponding ? 'Corresponding author' : '',
  ].filter(Boolean);
  const applied = $('applied-filters');
  const chip = label => {
    const chip = document.createElement('span');
    chip.textContent = label;
    return chip;
  };
  applied.replaceChildren(...labels.map(chip));
  if (inferred.length) {
    const group = document.createElement('div');
    group.className = 'inferred-filters';
    const heading = document.createElement('strong');
    heading.textContent = 'Filters from your search';
    group.append(heading, ...inferred.map(chip));
    applied.append(group);
  }
  applied.hidden = !labels.length && !inferred.length;
}

async function search() {
  const version=++searchVersion;
  updatePagination(false);
  $('search-error').hidden=true;
  $('result-count').textContent='Finding papers…';
  try {
    const f=filters();
    if(f.from && f.to && f.from>f.to) throw new Error('Publication date from must be on or before publication date to.');
    const selection=semanticQuery ? semanticConstraints(f,meta.countries) : f;
    const result=await searchPapers(selection,page);
    if(version!==searchVersion) return;
    showAppliedFilters(f,selection);
    total=result.total; pageSize=result.page_size;
    updateRss(f);
    $('papers').innerHTML=result.papers.map((row,i)=>card(row,(page-1)*pageSize+i+1)).join('');
    $('empty').hidden=total>0;
    $('result-count').textContent=semanticQuery
      ? `${total.toLocaleString()} ${total===1?'paper':'papers'} ranked by relevance`
      : `${total.toLocaleString()} ${total===1?'paper':'papers'} in this view`;
    $('view-description').hidden = view !== 'recent';
    $('view-description').textContent = view === 'recent' ? 'Published '+formatDate(recentPublicationWindow().from)+' to '+formatDate(recentPublicationWindow().to) : '';
    updatePagination(true);
    const {researcherGroup, ...savedFilters} = f;
    try {sessionStorage.setItem('pfinder-filters',JSON.stringify({...savedFilters, semantic:$('semantic-mode').checked}));} catch {}
  } catch(error) {
    if(version!==searchVersion) return;
    $('rss-updates').disabled=true;
    $('search-error').textContent=error.message;
    $('search-error').hidden=false;
    $('applied-filters').hidden=true;
    $('result-count').textContent='Search could not be completed';
    $('papers').innerHTML=''; $('empty').hidden=true;
  }
}

function updatePagination(ready) {
  for (const suffix of ['', '-top']) {
    $(`page-info${suffix}`).textContent = ready ? `Page ${page} of ${Math.max(1,Math.ceil(total/pageSize))}` : '';
    $(`previous${suffix}`).disabled = !ready || page <= 1;
    $(`next${suffix}`).disabled = !ready || page * pageSize >= total;
  }
}
function updateRss(f) {
  if(f.from && f.to && f.from>f.to) throw new Error('Publication date from must be on or before publication date to.');
  $('rss-updates').disabled=!meta.rss_url || Boolean(semanticQuery);
  if(!meta.rss_url || semanticQuery) return;
  const {sort, researcherGroup, ...subscription}=f;
  const url=new URL('/feed',meta.rss_url);
  url.searchParams.set('filters',JSON.stringify(subscription));
  $('rss-url').value=url.href;
  $('rss-summary').textContent=summary(f);
  $('rss-open').href=url.href;
  $('rss-date-note').hidden=!f.to;
}
function changed(delay = 200) { page=1; searchVersion++; clearTimeout(debounce); debounce=setTimeout(search,typeof delay === 'number' ? delay : 200); }
function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}

function setDiscoveryWindow(from, to) {
  from = validDate(from) ? from : '';
  to = validDate(to) ? to : '';
  discoveryWindow = {};
  if(from) discoveryWindow.discovered_from = from;
  if(to) discoveryWindow.discovered_to = to;
  $('discovery-filter').hidden = !from && !to;
  $('discovery-filter-label').textContent = `PFinder discovery dates · ${formatDate(from) || 'Any date'} to ${formatDate(to) || 'Any date'}`;
}
function restore(f) {
  setDiscoveryWindow(f.discovered_from, f.discovered_to);
  const text = key => typeof f[key] === 'string' ? f[key] : '';
  paperScope = {
    countries:[...new Set((Array.isArray(f.countries) ? f.countries : []).filter(code => meta.countries.some(item => item.code === code)))].sort(),
    account:text('account'), topic:text('topic'), product:text('product'),
    from:validDate(f.from) ? f.from : '', to:validDate(f.to) ? f.to : '',
    rolling_days:[30,90,365,730].includes(f.rolling_days) ? f.rolling_days : 0,
  };
  $('query').value = text('query');
  $('semantic-mode').checked = Boolean(meta.semantic_url &&
    (f.semantic === true || (f.semantic === undefined && !text('query'))));
  semanticQuery = $('semantic-mode').checked ? $('query').value.trim() : '';
  updateSearchMode();
  $('sort').value = text('sort') || 'date_desc';
  for(const id of ['first','corresponding']) $(id).checked = f[id] === true;
  view = ['recent','latest'].includes(f.view) ? 'recent' : 'all';
}

function updateSearchMode() {
  const semantic = $('semantic-mode').checked;
  $('sort').disabled = semantic;
  $('query').placeholder = semantic ? 'Studies that simulate battery cooling in electric vehicles'
    : 'Title, author, institution, or usage context';
}

function spreadPackedResearchers(group) {
  const children = group.children;
  if (children.length === 1) {
    children[0].x = group.x;
    children[0].y = group.y;
    return;
  }

  const positions = children.map(({x,y,r}) => ({x,y,r,dx:0,dy:0}));
  let best = positions.map(({x,y}) => ({x,y}));
  let bestScore = -Infinity;
  for (let step = 0; step <= 90; step++) {
    const nearest = positions.map(() => Infinity);
    for (let i = 0; i < positions.length; i++) {
      for (let j = i+1; j < positions.length; j++) {
        const a = positions[i], b = positions[j];
        const x = b.x-a.x, y = b.y-a.y;
        const distance = Math.max(0.01,Math.hypot(x,y));
        const gap = distance-a.r-b.r;
        nearest[i] = Math.min(nearest[i],gap);
        nearest[j] = Math.min(nearest[j],gap);
        const push = Math.min(2,18/Math.max(3,gap+4)**2);
        a.dx -= x/distance*push;
        a.dy -= y/distance*push;
        b.dx += x/distance*push;
        b.dy += y/distance*push;
      }
    }
    const minimum = Math.min(...nearest);
    const score = minimum + d3.mean(nearest);
    if (minimum >= -0.01 && score > bestScore) {
      bestScore = score;
      best = positions.map(({x,y}) => ({x,y}));
    }
    for (const position of positions) {
      const x = position.x+position.dx-group.x;
      const y = position.y+position.dy-group.y;
      const limit = Math.max(0,group.r-position.r-3);
      const scale = Math.min(1,limit/Math.max(0.01,Math.hypot(x,y)));
      position.x = group.x+x*scale;
      position.y = group.y+y*scale;
      position.dx = position.dy = 0;
    }
  }
  children.forEach((child,index) => Object.assign(child,best[index]));
}

let researcherHintTimer;
function showResearcherZoomHint(text, event) {
  const hint = $('researcher-zoom-hint');
  clearTimeout(researcherHintTimer);
  hint.textContent = text;
  hint.hidden = false;
  const panel = document.querySelector('.researcher-chart-inspector').getBoundingClientRect();
  const {width,height} = hint.getBoundingClientRect();
  const pointer = event?.detail > 0;
  const x = pointer ? event.clientX : panel.left;
  const y = pointer ? event.clientY : panel.bottom;
  let left = x+14;
  let top = y+18;
  if (pointer && left+width > panel.left && left < panel.right &&
      top < panel.bottom && top+height > panel.top) left = x-width-14;
  if (top+height > innerHeight-8) top = y-height-12;
  hint.style.left = `${Math.max(8,Math.min(innerWidth-width-8,left))}px`;
  hint.style.top = `${Math.max(8,Math.min(innerHeight-height-8,top))}px`;
  researcherHintTimer = setTimeout(() => { hint.hidden = true; },4300);
}

function renderResearcherPacking(researchers, paperAuthors, signal, grouping, animate, openGroup, zoomFrom, openCoauthorGroup, camera, focusedGroup, marks, selectResearcher) {
  const zoomHint = $('researcher-zoom-hint');
  zoomHint.hidden = true;
  $('researcher-zoom-out-hint').hidden = !focusedGroup;
  const network = $('researcher-network');
  network.hidden = !researchers.length;
  if (network.hidden) return;

  const ranked = [...researchers].sort((a,b) => b.paperCount - a.paperCount);
  const byField = new Map();
  for (const researcher of ranked) {
    if (!byField.has(researcher.field)) byField.set(researcher.field,[]);
    byField.get(researcher.field).push(researcher);
  }
  const limit = matchMedia('(max-width:760px)').matches ? 96 : 240;
  const fieldSamples = [...byField.values()];
  const selected = [];
  for (let rank = 0; rank < 6 && selected.length < limit; rank++) {
    for (const sample of fieldSamples) {
      if (sample[rank]) selected.push(sample[rank]);
      if (selected.length === limit) break;
    }
  }
  const included = new Set(selected.map(researcher => researcher.id));
  selected.push(...ranked.filter(researcher => !included.has(researcher.id)).slice(0,limit-selected.length));
  const marked = ranked.filter(researcher => marks.has(researcher.id));
  const missingMarks = marked.filter(researcher => !selected.includes(researcher));
  if (!focusedGroup && missingMarks.length) {
    for (let index = selected.length-1; index >= 0 && selected.length+missingMarks.length > limit; index--) {
      if (!marks.has(selected[index].id)) selected.splice(index,1);
    }
  }
  selected.push(...missingMarks);
  const byAccount = grouping === 'account';
  const nodeLayer = $('researcher-network-nodes');
  const duration = 680;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const motion = animate && !zoomFrom && !reducedMotion;
  let transitioning = false;
  const previous = new Map();
  if (motion) {
    for (const button of nodeLayer.querySelectorAll('.researcher-network-node')) {
      previous.set(button.dataset.researcher,button.getBoundingClientRect());
    }
  }
  const canvas = $('researcher-network-lines');
  const {width, height} = canvas;
  const category = researcher => byAccount ? researcher.institutions[0] : researcher.field;
  const nodes = selected.map(researcher => ({...researcher,group:focusedGroup || category(researcher)}));
  const groupMarks = d3.group(nodes.filter(node => marks.has(node.id)),node => node.group);
  function setGroupLabel(label,name,text) {
    const stars = (groupMarks.get(name) || []).map(node => {
      const star = document.createElement('span');
      star.className = 'researcher-mark-star';
      star.style.setProperty('--mark-color',marks.get(node.id).color);
      star.textContent = '★';
      star.setAttribute('aria-hidden','true');
      return star;
    });
    label.replaceChildren(...stars,text);
  }
  const fields = [...new Set(nodes.map(node => node.group))].sort();
  const colorFields = focusedGroup ? [...new Set(nodes.map(category))].sort() : fields;
  const mixedFields = Boolean(focusedGroup && (colorFields.length > 1 || colorFields[0] !== focusedGroup));
  const catalog = [...new Set([...(byAccount ? meta.universities : [...meta.fields,'Unclassified']),...fields,...colorFields])];
  const fieldColors = ['#e56e34','#4b6d8a','#4e7666','#755f8a','#a95d54','#547c87','#806632','#5269a2','#88677a','#36807b','#825d49','#7a7848'];
  const indexColor = index => fieldColors[index] ||
    `hsl(${Math.round(index*137.508)%360} 33% ${[38,48,53][index%3]}%)`;
  const palette = new Map([...fields,...colorFields].map(field => [field,indexColor(catalog.indexOf(field))]));
  const context = canvas.getContext('2d');
  const plot = $('researcher-network-plot');
  plot.setAttribute('aria-label',byAccount ? 'Researchers grouped by university' : 'Researchers grouped by research field');
  $('researcher-legend').open = false;
  $('researcher-legend').hidden = Boolean(focusedGroup);
  const coauthorCloseup = camera && !camera.out;
  plot.classList.toggle('researcher-plot-pannable',Boolean(coauthorCloseup));
  $('researcher-zoom-out-hint').textContent = coauthorCloseup
    ? 'Double-click a researcher or a coauthor link to zoom further. Drag to pan. Press Esc or double-click the empty background to zoom out.'
    : 'Press Esc or double-click the empty background to zoom out.';
  const fieldKeyContainer = $('researcher-field-key');
  fieldKeyContainer.hidden = !focusedGroup;
  fieldKeyContainer.style.minHeight = '';
  $('researcher-field-key-title').textContent = byAccount ? 'University affiliation' : 'Primary research field';
  const fieldKey = $('researcher-field-key-items');
  fieldKey.setAttribute('aria-label',byAccount ? 'University colors' : 'Research field colors');
  function renderColorKey(researchers) {
    const counts = d3.rollup(researchers,items => items.length,category);
    fieldKey.replaceChildren();
    for (const field of colorFields.filter(field => counts.has(field))) {
      const item = document.createElement('li');
      const swatch = document.createElement('span');
      swatch.style.backgroundColor = palette.get(field);
      swatch.setAttribute('aria-hidden','true');
      item.append(swatch,`${field} (${counts.get(field)})`);
      fieldKey.append(item);
    }
  }
  renderColorKey(focusedGroup ? nodes : []);
  if (focusedGroup) fieldKeyContainer.style.minHeight = `${fieldKeyContainer.getBoundingClientRect().height}px`;
  $('researcher-legend-heading').textContent = byAccount ? 'University legend' : 'Research field legend';
  $('researcher-network-legend').setAttribute('aria-label',byAccount ? 'Universities' : 'Research fields');
  $('researcher-grouping-description').textContent = focusedGroup
    ? byAccount
      ? 'Colors show university affiliations. Purple lines mark coauthorship across universities. Thicker lines indicate more papers written together.'
      : 'Colors show each researcher’s primary field. Purple lines mark coauthorship across fields. Thicker lines indicate more papers written together.'
    : byAccount
    ? 'Researchers are grouped by university affiliation on their latest matching paper. Circle area represents the number of matching papers.'
    : 'Researchers are grouped by research field. Circle area represents the number of matching papers.';
  let active = null;
  let highlightedGroup;
  let pinned = null;
  const tip = $('researcher-network-tip');
  tip.hidden = true;
  const selectedIds = new Set(nodes.map(node => node.id));
  const sharedPapers = new Map(nodes.map(node => [node.id,new Map()]));
  const coauthors = new Map(nodes.map(node => [node.id,new Set()]));
  for (const {authors, doi, title} of paperAuthors) {
    const displayed = authors.filter(id => selectedIds.has(id));
    if (displayed.length < 2) continue;
    for (const id of displayed) {
      sharedPapers.get(id).set(doi,title);
      for (const other of displayed) if (other !== id) coauthors.get(id).add(other);
    }
  }
  const links = [];
  if (!openGroup) {
    const indexById = new Map(nodes.map((node,index) => [node.id,index]));
    nodes.forEach((node,index) => {
      for (const id of coauthors.get(node.id)) {
        const other = indexById.get(id);
        if (other > index) {
          const weight = [...sharedPapers.get(node.id).keys()].filter(doi => sharedPapers.get(id).has(doi)).length;
          links.push({source:node,target:nodes[other],weight});
        }
      }
    });
  }

  const grouped = d3.group(nodes,node => node.group);
  const hierarchy = d3.hierarchy({children:[...grouped].map(([name,children]) => ({name,children}))})
    .sum(item => item.paperCount || 0)
    .sort((a,b) => b.value-a.value);
  d3.pack().size([width-32,height-32]).padding(9)(hierarchy);
  hierarchy.children.forEach(spreadPackedResearchers);
  const groupTip = $('researcher-group-tip');
  groupTip.hidden = true;
  const groupByResearcher = new Map(nodes.map(node => [node.id,node.group]));
  const papersByGroup = new Map(fields.map(name => [name,new Set()]));
  for (const {authors,doi} of paperAuthors) {
    for (const id of authors) papersByGroup.get(groupByResearcher.get(id))?.add(doi);
  }

  function showGroupTip(group) {
    highlightGroup(group.data.name);
    const {name,children} = group.data;
    const title = document.createElement('strong');
    title.textContent = name;
    const counts = document.createElement('span');
    const papers = papersByGroup.get(name).size;
    counts.textContent = `${children.length} ${children.length === 1 ? 'researcher' : 'researchers'} shown · ${papers} distinct ${papers === 1 ? 'paper' : 'papers'}`;
    const breakdown = d3.rollups(children,items => items.length,node => byAccount ? node.field : node.institutions[0])
      .sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]));
    const summary = document.createElement('span');
    summary.textContent = `${byAccount ? 'Top research fields' : 'Top university affiliations'}: ${breakdown.slice(0,3).map(([label,count]) => `${label} (${count})`).join(' · ')}`;
    groupTip.replaceChildren(title,counts,summary);
    if (openGroup) {
      const hint = document.createElement('span');
      hint.textContent = 'Click to zoom in and explore researchers.';
      groupTip.append(hint);
    }
    groupTip.hidden = false;
    tip.hidden = true;

  }

  const fieldLabels = $('researcher-field-labels');
  const chartTitle = $('researcher-chart-title');
  chartTitle.hidden = !focusedGroup;
  if (focusedGroup) setGroupLabel(chartTitle,focusedGroup,focusedGroup);
  function exploreGroup(group, researcher) {
    const {x,y,r} = geometry.get(group);
    openGroup(group.data.name,{
      x: x/width,
      y: y/height,
      scale: r/((width-32)/2),
      researcherId: researcher?.id,
      researcherBounds: researcher?.button.getBoundingClientRect()
    });
  }
  fieldLabels.replaceChildren(...(focusedGroup ? [] : hierarchy.children).map(group => {
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'researcher-field-label';
    label.classList.toggle('researcher-search-mark',groupMarks.has(group.data.name));
    setGroupLabel(label,group.data.name,group.data.name);
    label.setAttribute('aria-label',`${openGroup ? 'Explore' : 'About'} ${group.data.name}`);
    if (byAccount) {
      label.classList.add('researcher-account-label');
      label.style.width = `${Math.min(160,group.r*1.8)/width*100}%`;
    }
    label.style.left = `${(group.x+16)/width*100}%`;
    label.style.top = `${(group.y-group.r+16)/height*100}%`;
    label.style.setProperty('--field-color',palette.get(group.data.name));
    label.dataset.group = group.data.name;
    for (const event of ['pointerenter','focus']) {
      label.addEventListener(event,() => showGroupTip(group));
    }
    label.addEventListener('click',() => openGroup ? exploreGroup(group) : showGroupTip(group));
    return label;
  }));
  for (const leaf of hierarchy.leaves()) {
    Object.assign(leaf.data,{x:leaf.x+16,y:leaf.y+16,r:leaf.r});
  }
  if (links.length) {
    const group = hierarchy.children[0];
    const cx = group.x+16, cy = group.y+16;
    for (const node of nodes) node.r *= .85;
    d3.forceSimulation(nodes).stop()
      .force('links',d3.forceLink(links)
        .distance(({source,target,weight}) => source.r+target.r+58/Math.sqrt(weight))
        .strength(({source,target,weight}) => Math.min(.5,.18*Math.sqrt(weight)) /
          Math.sqrt(Math.max(coauthors.get(source.id).size,coauthors.get(target.id).size))))
      .force('charge',d3.forceManyBody().strength(-48))
      .force('collision',d3.forceCollide(node => node.r+9).iterations(3))
      .force('x',d3.forceX(cx).strength(.018))
      .force('y',d3.forceY(cy).strength(.018))
      .tick(links.length > 1500 ? 100 : 130);
    const extent = d3.max(nodes,node => Math.hypot(node.x-cx,node.y-cy)+node.r);
    const scale = Math.min(1.35,group.r*.86/extent);
    for (const node of nodes) {
      node.x = cx+(node.x-cx)*scale;
      node.y = cy+(node.y-cy)*scale;
      node.r *= scale;
    }
  }

  let labelConnectors = [];
  let labelWidth, labelHeight;
  let frame;
  let expandedGroup;
  const geometry = new Map(hierarchy.children.map(group => [group,{x:group.x+16,y:group.y+16,r:group.r}]));
  const groupByName = new Map(hierarchy.children.map(group => [group.data.name,group]));
  const groupLayers = new Map();
  const clusterById = new Map();
  const drifting = !openGroup && !reducedMotion && (!camera || camera.out);
  const clusters = [];
  let hoveredCluster;
  let driftFrame;
  if (drifting) {
    const nodeById = new Map(nodes.map(node => [node.id,node]));
    for (const node of nodes) {
      if (clusterById.has(node.id) || !coauthors.get(node.id).size) continue;
      const cluster = {members:[node],dx:0,dy:0,scale:1,phase:clusters.length*2.4};
      clusterById.set(node.id,cluster);
      for (const member of cluster.members) {
        for (const id of coauthors.get(member.id)) {
          if (clusterById.has(id)) continue;
          clusterById.set(id,cluster);
          cluster.members.push(nodeById.get(id));
        }
      }
      cluster.x = d3.mean(cluster.members,member => member.x);
      cluster.y = d3.mean(cluster.members,member => member.y);
      cluster.halfWidth = d3.max(cluster.members,member => Math.abs(member.x-cluster.x)+member.r);
      cluster.halfHeight = d3.max(cluster.members,member => Math.abs(member.y-cluster.y)+member.r);
      cluster.period = 3900+(clusters.length*733)%2500;
      clusters.push(cluster);
    }
  }
  function separateClusters() {
    for (let pass = 0; pass < 3; pass++) {
      let moved = false;
      for (let i = 0; i < clusters.length; i++) {
        const a = clusters[i];
        for (let j = i+1; j < clusters.length; j++) {
          const b = clusters[j];
          const dx = b.x+b.dx-a.x-a.dx;
          const dy = b.y+b.dy-a.y-a.dy;
          if (Math.abs(dx) > a.halfWidth*a.scale+b.halfWidth*b.scale+2 ||
              Math.abs(dy) > a.halfHeight*a.scale+b.halfHeight*b.scale+2) continue;
          let overlap = 0, pushX = 0, pushY = 0;
          for (const first of a.members) {
            for (const second of b.members) {
              const x = dx+(second.x-b.x)*b.scale-(first.x-a.x)*a.scale;
              const y = dy+(second.y-b.y)*b.scale-(first.y-a.y)*a.scale;
              const distance = Math.hypot(x,y);
              const gap = first.r*a.scale+second.r*b.scale+2-distance;
              if (gap <= overlap) continue;
              overlap = gap;
              pushX = distance ? x/distance : 1;
              pushY = distance ? y/distance : 0;
            }
          }
          if (!overlap) continue;
          if (a.held && b.held) continue;
          const push = overlap*(a.held || b.held ? 1 : .5);
          if (!a.held) { a.dx -= pushX*push; a.dy -= pushY*push; }
          if (!b.held) { b.dx += pushX*push; b.dy += pushY*push; }
          moved = true;
        }
      }
      if (!moved) break;
    }
  }
  function drift(now) {
    if (transitioning || lensNode) {
      driftFrame = requestAnimationFrame(drift);
      return;
    }
    const pinnedCluster = pinned && clusterById.get(pinned.id);
    for (const cluster of clusters) {
      cluster.held = cluster === hoveredCluster || cluster === pinnedCluster;
      cluster.layer.toggleAttribute('data-held',cluster.held);
      if (!cluster.held) {
        const x = 7*Math.sin(now/cluster.period+cluster.phase);
        const y = 5*Math.sin(now/(cluster.period*1.37)+cluster.phase*1.3);
        cluster.dx += (x-cluster.dx)*.045;
        cluster.dy += (y-cluster.dy)*.045;
      }
      if (!cluster.held) cluster.scale += (1-cluster.scale)*.19;
      else if (!cluster.wasHeld) {
        // Choose a fixed expansion for this hover so collision corrections cannot
        // repeatedly grow and shrink the cluster.
        cluster.targetScale = 1.10;
        for (const other of clusters) {
          if (other === cluster) continue;
          for (const member of cluster.members) {
            const reach = Math.hypot(member.x-cluster.x,member.y-cluster.y)+member.r;
            const x = cluster.x+cluster.dx+(member.x-cluster.x)*cluster.scale;
            const y = cluster.y+cluster.dy+(member.y-cluster.y)*cluster.scale;
            for (const neighbor of other.members) {
              const nx = other.x+other.dx+(neighbor.x-other.x)*other.scale;
              const ny = other.y+other.dy+(neighbor.y-other.y)*other.scale;
              const gap = Math.hypot(x-nx,y-ny)-member.r*cluster.scale-neighbor.r*other.scale-3;
              cluster.targetScale = Math.min(cluster.targetScale,cluster.scale+Math.max(0,gap)/reach);
            }
          }
        }
        cluster.targetScale = Math.max(cluster.scale,cluster.targetScale);
      }
      if (cluster.held) cluster.scale += (cluster.targetScale-cluster.scale)*.19;
      cluster.wasHeld = cluster.held;
    }
    separateClusters();
    const group = hierarchy.children[0];
    for (const cluster of clusters) {
      cluster.layer.style.transform = `translate(${cluster.dx/group.r*50}%,${cluster.dy/group.r*50}%) scale(${cluster.scale})`;
    }
    paint();
    driftFrame = requestAnimationFrame(drift);
  }
  let pathsForSelection;
  let edgePaths = [];
  let lensFrame;
  let lensNode;
  let lensTarget;
  let lensAmount = 0;
  let lensWanted = 0;
  let lensMoving = false;
  let displaced = [];
  function lensPosition(node) {
    const cluster = clusterById.get(node.id);
    const scale = cluster?.scale || 1;
    return {
      x: cluster ? cluster.x+cluster.dx+(node.x-cluster.x)*scale : node.x,
      y: cluster ? cluster.y+cluster.dy+(node.y-cluster.y)*scale : node.y,
      r: node.r*scale,
      scale
    };
  }
  function updateLens() {
    lensFrame = undefined;
    for (const node of displaced) {
      node.lensX = node.lensY = 0;
      node.button.style.transform = '';
    }
    displaced = [];
    if (lensNode) lensNode.button.style.transform = '';
    if (lensTarget && lensNode !== lensTarget) {
      lensNode = lensTarget;
      lensAmount = 0;
    }
    lensAmount += (lensWanted-lensAmount)*(lensWanted > lensAmount ? .58 : .26);
    if (Math.abs(lensWanted-lensAmount) < .005) lensAmount = lensWanted;
    if (!lensAmount && !lensTarget) lensNode = undefined;
    if (lensNode && lensAmount) {
      const focus = lensNode;
      const positions = new Map(nodes.map(node => [node,lensPosition(node)]));
      const origin = positions.get(focus);
      const padding = 2;
      let growth = origin.r*lensAmount;
      for (let attempt = 0; attempt < 8; attempt++,growth /= 2) {
        const moves = [];
        for (const node of nodes) {
          if (node === focus) continue;
          const position = positions.get(node);
          const dx = position.x-origin.x, dy = position.y-origin.y;
          const distance = Math.hypot(dx,dy);
          const clearance = distance-origin.r-position.r;
          const nudge = growth*.45*Math.max(0,1-clearance/(origin.r*2+10));
          const shift = Math.max(nudge,growth+padding-clearance);
          if (shift > 0 && distance) moves.push({node,x:dx*shift/distance,y:dy*shift/distance});
        }
        const offsets = new Map(moves.map(move => [move.node,move]));
        const overlaps = moves.some(({node,x,y}) => nodes.some(other => {
          if (other === node || other === focus) return false;
          const offset = offsets.get(other);
          const a = positions.get(node), b = positions.get(other);
          const dx = b.x-a.x, dy = b.y-a.y;
          const minimum = Math.min(a.r+b.r+padding,Math.hypot(dx,dy));
          return Math.hypot(dx+(offset?.x || 0)-x,dy+(offset?.y || 0)-y) < minimum-.01;
        }));
        if (overlaps) continue;
        for (const {node,x,y} of moves) {
          node.lensX = x/positions.get(node).scale;
          node.lensY = y/positions.get(node).scale;
          node.button.style.transform = `translate(${(node.lensX/(2*node.r)-.5)*100}%, ${(node.lensY/(2*node.r)-.5)*100}%)`;
          displaced.push(node);
        }
        focus.button.style.transform = `translate(-50%, -50%) scale(${1+growth/origin.r})`;
        break;
      }
    }
    pathsForSelection = undefined;
    paint();
    if (lensNode !== lensTarget || lensAmount !== lensWanted) lensFrame = requestAnimationFrame(updateLens);
  }
  function setLens(event) {
    lensTarget = undefined;
    lensWanted = 0;
    if (event?.pointerType === 'mouse' && !event.buttons && !lensMoving && !reducedMotion) {
      const bounds = canvas.getBoundingClientRect();
      const group = hierarchy.children[0];
      const view = geometry.get(group);
      const scale = view.r/group.r;
      const x = ((event.clientX-bounds.left)*width/bounds.width-view.x)/scale+group.x+16;
      const y = ((event.clientY-bounds.top)*height/bounds.height-view.y)/scale+group.y+16;
      const reach = 32*width/bounds.width/scale;
      let closest = reach;
      for (const node of nodes) {
        const position = lensPosition(node);
        const distance = Math.max(0,Math.hypot(x-position.x,y-position.y)-position.r);
        if (distance >= closest) continue;
        lensTarget = node;
        closest = distance;
      }
      if (lensTarget) lensWanted = .38*(1-closest/reach)**2;
    }
    if (lensFrame === undefined && (lensNode !== lensTarget || lensAmount !== lensWanted)) {
      if (!lensAmount) lensNode = lensTarget;
      lensFrame = requestAnimationFrame(updateLens);
    }
  }
  function coauthorLinkAt(event) {
    const bounds = canvas.getBoundingClientRect();
    const group = hierarchy.children[0];
    const view = geometry.get(group);
    const scale = view.r/group.r;
    const point = node => {
      const cluster = clusterById.get(node.id);
      const position = lensPosition(node);
      const x = position.x+(node.lensX || 0)*(cluster?.scale || 1);
      const y = position.y+(node.lensY || 0)*(cluster?.scale || 1);
      return [
        (view.x+(x-group.x-16)*scale)*bounds.width/width+bounds.left,
        (view.y+(y-group.y-16)*scale)*bounds.height/height+bounds.top
      ];
    };
    let closest;
    let best = Infinity;
    for (const {source,target,weight} of links) {
      const [ax,ay] = point(source);
      const [bx,by] = point(target);
      const dx = bx-ax, dy = by-ay;
      const lengthSquared = dx*dx+dy*dy;
      if (!lengthSquared) continue;
      const t = ((event.clientX-ax)*dx+(event.clientY-ay)*dy)/lengthSquared;
      if (t < 0 || t > 1) continue;
      const distance = Math.hypot(event.clientX-ax-t*dx,event.clientY-ay-t*dy);
      const emphasized = source === pinned || target === pinned;
      const tolerance = (emphasized ? 7 : 4)+Math.min(2,Math.log2(weight)*.625);
      const score = distance/tolerance+(emphasized ? 0 : 1);
      if (distance <= tolerance && score < best) {
        best = score;
        closest = emphasized ? pinned : t < .5 ? source : target;
      }
    }
    return closest;
  }
  if (focusedGroup && links.length) {
    plot.addEventListener('dblclick',event => {
      if (event.target.closest('button') || event.defaultPrevented) return;
      const node = coauthorLinkAt(event);
      if (!node) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      openCoauthorGroup?.get(node.id)?.();
    },{capture:true,signal});
  }
  function coauthorPaths() {
    if (pathsForSelection === pinned) return edgePaths;
    pathsForSelection = pinned;
    const pathsByCluster = new Map();
    for (const {source,target,weight} of links) {
      const cluster = clusterById.get(source.id);
      if (!pathsByCluster.has(cluster)) pathsByCluster.set(cluster,new Map());
      const styles = pathsByCluster.get(cluster);
      const emphasized = Boolean(pinned && (source === pinned || target === pinned));
      const color = focusedGroup && category(source) !== category(target) ? '#784e9c' : emphasized ? '#254d69' : '#627788';
      const degree = Math.max(coauthors.get(source.id).size,coauthors.get(target.id).size);
      const alpha = emphasized ? .95 : pinned ? .09 : Math.max(.05,.38/Math.sqrt(degree));
      const lineWidth = (emphasized ? 1.9 : .9)+Math.min(4,Math.log2(weight)*1.25);
      const key = `${color}/${alpha}/${lineWidth}`;
      if (!styles.has(key)) styles.set(key,{path:new Path2D(),color,alpha,lineWidth,cluster});
      const {path} = styles.get(key);
      path.moveTo(source.x+(source.lensX || 0),source.y+(source.lensY || 0));
      path.lineTo(target.x+(target.lensX || 0),target.y+(target.lensY || 0));
    }
    edgePaths = [...pathsByCluster.values()].flatMap(styles => [...styles.values()]).sort((a,b) => a.alpha-b.alpha);
    return edgePaths;
  }
  signal.addEventListener('abort',() => {
    cancelAnimationFrame(frame);
    cancelAnimationFrame(driftFrame);
    cancelAnimationFrame(lensFrame);
  },{once:true});
  function paint() {
    context.clearRect(0,0,width,height);
    for (const group of openGroup ? hierarchy.children : []) {
      const color = palette.get(group.data.name);
      context.beginPath();
      const {x,y,r} = geometry.get(group);
      context.arc(x,y,r,0,2*Math.PI);
      context.fillStyle = color;
      const highlighted = highlightedGroup === group.data.name;
      context.globalAlpha = highlighted ? 0.16 : 0.1;
      context.fill();
      context.globalAlpha = highlighted ? 1 : 0.5;
      context.strokeStyle = color;
      context.lineWidth = highlighted ? 3 : 1;
      context.stroke();
      context.globalAlpha = 1;
    }
    context.strokeStyle = '#8898a6';
    context.lineWidth = 0.7;
    context.beginPath();
    for (const {group,fromX,fromY,toX,toY} of labelConnectors) {
      const {x,y,r} = geometry.get(group);
      context.moveTo(x+(fromX-group.x-16)*r/group.r,y+(fromY-group.y-16)*r/group.r);
      context.lineTo(toX,toY);
    }
    context.stroke();
    if (links.length) {
      const group = hierarchy.children[0];
      const {x,y,r} = geometry.get(group);
      const scale = r/group.r;
      context.save();
      context.translate(x,y);
      context.scale(scale,scale);
      context.translate(-group.x-16,-group.y-16);
      for (const {path,color,alpha,lineWidth,cluster} of coauthorPaths()) {
        if (cluster) {
          context.save();
          context.translate(cluster.x+cluster.dx,cluster.y+cluster.dy);
          context.scale(cluster.scale,cluster.scale);
          context.translate(-cluster.x,-cluster.y);
        }
        context.strokeStyle = color;
        context.globalAlpha = alpha;
        context.lineWidth = lineWidth/(scale*(cluster?.scale || 1));
        context.stroke(path);
        if (cluster) context.restore();
      }
      context.restore();
    }
    for (const [group,layer] of groupLayers) {
      const {x,y,r} = geometry.get(group);
      const dx = x-group.x-16, dy = y-group.y-16;
      const transform = dx || dy || r !== group.r
        ? `translate(${dx/group.r*50}%, ${dy/group.r*50}%) scale(${r/group.r})` : '';
      if (layer.style.transform !== transform) layer.style.transform = transform;
    }
    if (openGroup && labelWidth) {
      hierarchy.children.forEach((group,index) => {
        const {x,y} = geometry.get(group);
        const dx = (x-group.x-16)*labelWidth/width;
        const dy = (y-group.y-16)*labelHeight/height;
        fieldLabels.children[index].style.translate = `${dx}px ${dy}px`;
      });
    }

  }

  function highlightGroup(name) {
    if (highlightedGroup === name) return;
    highlightedGroup = name;
    paint();
  }

  function separateOverviewBubbles(items, hovered, selected) {
    const circles = items.map(([group]) => ({
      circle:geometry.get(group), held:group === hovered || group === selected
    }));
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (let i = 0; i < circles.length; i++) {
        const {circle:a,held:holdA} = circles[i];
        for (let j = i+1; j < circles.length; j++) {
          const {circle:b,held:holdB} = circles[j];
          if (holdA && holdB) continue;
          const dx = b.x-a.x, dy = b.y-a.y;
          const distance = Math.hypot(dx,dy);
          const overlap = a.r+b.r+1-distance;
          if (overlap <= 0) continue;
          const push = overlap*(holdA || holdB ? 1 : .5);
          const x = distance ? dx/distance*push : push;
          const y = distance ? dy/distance*push : 0;
          if (!holdA) {
            a.x = Math.max(a.r+2,Math.min(width-a.r-2,a.x-x));
            a.y = Math.max(a.r+2,Math.min(height-a.r-2,a.y-y));
          }
          if (!holdB) {
            b.x = Math.max(b.r+2,Math.min(width-b.r-2,b.x+x));
            b.y = Math.max(b.r+2,Math.min(height-b.r-2,b.y+y));
          }
          moved = true;
        }
      }
      if (!moved) return;
    }
    // Reduce radii only where the plot edge or a held bubble leaves no room to move.
    for (let i = 0; i < circles.length; i++) {
      const {circle:a,held:holdA} = circles[i];
      for (let j = i+1; j < circles.length; j++) {
        const {circle:b,held:holdB} = circles[j];
        const available = Math.max(0,Math.hypot(b.x-a.x,b.y-a.y)-1);
        if (a.r+b.r <= available) continue;
        if (holdA !== holdB) {
          const fixed = holdA ? a : b;
          const free = holdA ? b : a;
          free.r = Math.min(free.r,Math.max(.1,available-fixed.r));
        }
        const scale = Math.max(.001,available/(a.r+b.r));
        if (scale < 1) {
          a.r *= scale;
          b.r *= scale;
        }
      }
    }
  }

  function expand(group) {
    if (!openGroup || reducedMotion || (frame !== undefined && expandedGroup === group)) return;
    expandedGroup = group;
    cancelAnimationFrame(frame);
    const start = performance.now();
    const from = new Map(geometry);
    const clamp = (value,r,extent) => Math.max(r+2,Math.min(extent-r-2,value));
    const radius = group && Math.min(group.r*1.28,(Math.min(width,height)/2-4)/1.028);
    const breathingRadius = radius*1.028;
    const cx = group && clamp(from.get(group).x,breathingRadius,width);
    const cy = group && clamp(from.get(group).y,breathingRadius,height);
    const pinnedGroup = pinned && groupByName.get(pinned.group);
    const targets = hierarchy.children.map(item => {
      if (item === group) return [item,{x:cx,y:cy,r:radius}];
      if (item === pinnedGroup) return [item,from.get(item)];
      let x = item.x+16, y = item.y+16, r = item.r;
      if (group) {
        const dx = x-cx, dy = y-cy;
        const distance = Math.hypot(dx,dy);
        const pressure = Math.max(0,1-(distance-item.r)/(radius*2.8));
        r *= 1-Math.min(.26,pressure*.24);
        const push = Math.max(0,radius+r+5-distance)+pressure*8;
        if (distance) {
          x = clamp(x+dx/distance*push,r,width);
          y = clamp(y+dy/distance*push,r,height);
        }
      }
      return [item,{x,y,r}];
    });
    function step(now) {
      if (transitioning) {
        frame = requestAnimationFrame(step);
        return;
      }
      const elapsed = now-start;
      const progress = Math.min(1,elapsed/160);
      const blend = 1-(1-progress)**3;
      const breath = elapsed < 120
        ? .028*Math.sin(elapsed/120*Math.PI/2)
        : .014*(1+Math.cos((elapsed-120)/2400*2*Math.PI));
      targets.forEach(([item,target],index) => {
        const initial = from.get(item);
        const pulse = item === group ? target.r*breath : 0;
        const floating = item !== group && item !== pinnedGroup;
        const period = 3700+(index*719)%2100;
        const x = floating ? clamp(target.x+4.2*Math.sin(now/period+index*2.4),target.r,width) : target.x;
        const y = floating ? clamp(target.y+4.2*Math.sin(now/(period*1.31)+index*1.7),target.r,height) : target.y;
        geometry.set(item,{
          x:initial.x+(x-initial.x)*blend,
          y:initial.y+(y-initial.y)*blend,
          r:initial.r+(target.r-initial.r)*blend+pulse
        });
      });
      separateOverviewBubbles(targets,group,pinnedGroup);
      paint();
      frame = requestAnimationFrame(step);
    }
    frame = requestAnimationFrame(step);
  }

  const detail = $('researcher-network-detail');
  const overview = openGroup
    ? `${nodes.length.toLocaleString()} of ${researchers.length.toLocaleString()} researchers on the chart. Select a group to explore.`
    : 'Circle area represents the number of matching papers. Thicker lines indicate more papers written together.';
  detail.textContent = overview;
  function updateCoauthorFocus() {
    const selected = !openGroup && pinned;
    const showFocusedKey = coauthorCloseup || Boolean(focusedGroup && selected);
    const researchersInFocus = [];
    for (const node of nodes) {
      const related = selected && (node === pinned || coauthors.get(pinned.id).has(node.id));
      node.button.classList.toggle('researcher-related',Boolean(related));
      node.button.classList.toggle('researcher-unrelated',Boolean(selected && !related));
      if (showFocusedKey && node.button.tabIndex !== -1 && (selected ? related : camera.ids.has(node.id))) {
        researchersInFocus.push(node);
      }
    }
    renderColorKey(showFocusedKey ? researchersInFocus : focusedGroup ? nodes : []);
    paint();
  }
  function clearSelection() {
    if (pinned) selectResearcher();
    pinned = active = null;
    tip.hidden = true;
    groupTip.hidden = true;
    detail.textContent = overview;
    for (const node of nodes) node.button.setAttribute('aria-pressed','false');
    highlightGroup(undefined);
    if (openGroup) expand();
    updateCoauthorFocus();
  }
  function show(node) {
    groupTip.hidden = true;
    active = node;
    const name = document.createElement('strong');
    name.textContent = node.name;
    const affiliation = document.createElement('span');
    affiliation.textContent = node.institutions.join(' · ');
    const context = document.createElement('span');
    context.textContent = `${node.field} · ${node.paperCount} ${node.paperCount === 1 ? 'paper' : 'papers'}`;
    const latest = document.createElement('span');
    const link = document.createElement('a');
    link.href = safeUrl(node.doi);
    link.textContent = node.title;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    latest.append(`${formatDate(node.published)} · `,link);
    const collaboration = document.createElement('span');
    const count = coauthors.get(node.id).size;
    collaboration.textContent = count ? `${count} ${count === 1 ? 'coauthor' : 'coauthors'} shown` : 'No coauthors shown';
    tip.replaceChildren(name,affiliation,context,latest,collaboration);
    if (focusedGroup && !byAccount) {
      const related = [...node.fields.keys()].filter(field => field !== node.field);
      if (related.length) {
        const otherFields = document.createElement('span');
        otherFields.textContent = `Other fields on matching papers: ${related.sort().join(' · ')}`;
        tip.append(otherFields);
      }
    }
    tip.hidden = false;
    highlightGroup(node.group);
    const title = document.createElement('strong');
    title.textContent = node.name;
    detail.replaceChildren(title, ` · ${node.institutions.join(' · ')} · ${node.field} · ${node.paperCount} ${node.paperCount === 1 ? 'paper' : 'papers'} · Latest: `, link.cloneNode(true), ` (${formatDate(node.published)})`);
    if (node === pinned && openCoauthorGroup?.has(node.id)) {
      const zoom = document.createElement('button');
      zoom.type = 'button';
      zoom.className = 'button';
      zoom.textContent = 'Zoom into coauthor group';
      zoom.addEventListener('click',openCoauthorGroup.get(node.id));
      tip.append(zoom);
    }
  }
  for (const group of hierarchy.children) {
    const layer = document.createElement('div');
    layer.className = 'researcher-network-group';
    layer.style.left = `${(group.x+16-group.r)/width*100}%`;
    layer.style.top = `${(group.y+16-group.r)/height*100}%`;
    layer.style.width = layer.style.height = `${group.r*2/width*100}%`;
    groupLayers.set(group,layer);
  }
  for (const cluster of clusters) {
    const group = hierarchy.children[0];
    cluster.layer = document.createElement('div');
    cluster.layer.className = 'researcher-coauthor-cluster';
    cluster.layer.style.transformOrigin = `${50+(cluster.x-group.x-16)/group.r*50}% ${50+(cluster.y-group.y-16)/group.r*50}%`;
    groupLayers.get(group).append(cluster.layer);
  }
  for (const node of nodes) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'researcher-network-node';
    const mark = marks.get(node.id);
    if (mark) {
      button.classList.add('researcher-search-mark');
      button.style.setProperty('--mark-color',mark.color);
    }
    const group = groupByName.get(node.group);
    button.style.width = button.style.height = `${node.r/group.r*100}%`;
    button.style.left = `${50+(node.x-group.x-16)/group.r*50}%`;
    button.style.top = `${50+(node.y-group.y-16)/group.r*50}%`;
    button.style.setProperty('--researcher-color',palette.get(focusedGroup ? category(node) : node.group));
    button.dataset.researcher = node.id;
    node.button = button;
    button.setAttribute('aria-label',`${node.name}, ${node.field}, ${node.paperCount} ${node.paperCount === 1 ? 'paper' : 'papers'}${mark ? ', search highlight' : ''}`);
    button.setAttribute('aria-pressed','false');
    for (const event of ['pointerenter','focus']) button.addEventListener(event,() => show(node));
    const zoomCoauthors = openCoauthorGroup?.get(node.id);
    if (zoomCoauthors) button.addEventListener('dblclick',event => {
      event.preventDefault();
      zoomCoauthors();
    });
    button.addEventListener('click',event => {
      if (openGroup) {
        exploreGroup(group,node);
        return;
      }
      if (event.detail > 1 && zoomCoauthors) return;
      if (pinned === node) {
        if (!coauthorCloseup) zoomHint.hidden = true;
        clearSelection();
        return;
      }
      pinned?.button.setAttribute('aria-pressed','false');
      pinned = node;
      selectResearcher(node);
      button.setAttribute('aria-pressed','true');
      show(node);
      if (openGroup) expand(group);
      if (!openGroup) updateCoauthorFocus();
      if (zoomCoauthors && !coauthorCloseup) showResearcherZoomHint('Double-click a researcher in this group to zoom in.',event);
    });
    (clusterById.get(node.id)?.layer || groupLayers.get(group)).append(button);
  }
  nodeLayer.replaceChildren(...groupLayers.values());
  let dismissTip;
  function scheduleTipDismissal() {
    clearTimeout(dismissTip);
    dismissTip = setTimeout(() => {
      if (!pinned && !tip.contains(document.activeElement)) clearSelection();
    },450);
  }
  signal.addEventListener('abort',() => clearTimeout(dismissTip),{once:true});
  tip.addEventListener('pointerenter',() => clearTimeout(dismissTip),{signal});
  tip.addEventListener('pointerleave',scheduleTipDismissal,{signal});
  plot.addEventListener('pointerenter',() => clearTimeout(dismissTip),{signal});
  plot.addEventListener('pointerleave',() => {
    expand(pinned ? groupByName.get(pinned.group) : undefined);
    if (pinned) show(pinned);
    else if (tip.hidden) clearSelection();
    else scheduleTipDismissal();
  },{signal});
  function groupAt(event) {
    if (event.target.closest('button')) return;
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX-bounds.left)*width/bounds.width;
    const y = (event.clientY-bounds.top)*height/bounds.height;
    const contains = item => {
      const circle = geometry.get(item);
      return Math.hypot(x-circle.x,y-circle.y) <= circle.r;
    };
    return expandedGroup && contains(expandedGroup) ? expandedGroup : hierarchy.children.find(contains);
  }
  plot.style.cursor = '';
  {
    let hoveredGroup;
    let magnified = new Set();
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
    function magnifyNearby(event, group) {
      if (focusedGroup) {
        setLens(event);
        return;
      }
      const nearby = new Set();
      if (event?.pointerType === 'mouse' && group && !hoveredCluster && !reduceMotion.matches) {
        const bounds = canvas.getBoundingClientRect();
        const circle = geometry.get(group);
        const scale = circle.r/group.r;
        for (const node of group.data.children) {
          const cluster = clusterById.get(node.id);
          if (cluster) continue;
          const x = bounds.left+(circle.x+(node.x-group.x-16)*scale)/width*bounds.width;
          const y = bounds.top+(circle.y+(node.y-group.y-16)*scale)/height*bounds.height;
          const radius = node.r*scale/width*bounds.width;
          const distance = Math.max(0,Math.hypot(event.clientX-x,event.clientY-y)-radius);
          if (distance >= 35) continue;
          node.button.style.setProperty('--bubble-scale',String(1+.35*(1-distance/35)**2));
          nearby.add(node);
        }
      }
      for (const node of magnified) {
        if (!nearby.has(node)) node.button.style.removeProperty('--bubble-scale');
      }
      magnified = nearby;
    }
    function updateHover(event) {
      if (transitioning) return;
      const label = event.target.closest('.researcher-field-label');
      const researcher = event.target.closest('.researcher-network-node');
      const group = label ? groupByName.get(label.dataset.group)
        : researcher ? groupByName.get(groupById.get(researcher.dataset.researcher)) : groupAt(event);
      plot.style.cursor = openGroup && group && !researcher ? 'zoom-in' : '';
      if (clusters.length && event.pointerType === 'mouse') {
        const bounds = canvas.getBoundingClientRect();
        const x = (event.clientX-bounds.left)*width/bounds.width;
        const y = (event.clientY-bounds.top)*height/bounds.height;
        let next = researcher ? clusterById.get(researcher.dataset.researcher) : undefined;
        const distanceToMember = (cluster,member) => {
          const mx = cluster.x+cluster.dx+(member.x-cluster.x)*cluster.scale;
          const my = cluster.y+cluster.dy+(member.y-cluster.y)*cluster.scale;
          return Math.hypot(x-mx,y-my)-member.r*cluster.scale;
        };
        if (!label) {
          const unitsPerPixel = width/bounds.width;
          if (hoveredCluster?.members.some(member => distanceToMember(hoveredCluster,member) < 36*unitsPerPixel)) {
            next = hoveredCluster;
          } else if (!next) {
            let closest = 24*unitsPerPixel;
            for (const cluster of clusters) {
              for (const member of cluster.members) {
                const distance = distanceToMember(cluster,member);
                if (distance < closest) {
                  next = cluster;
                  closest = distance;
                }
              }
            }
          }
        }
        hoveredCluster = next;
      }
      magnifyNearby(event,group);
      if (group === hoveredGroup) return;
      hoveredGroup = group;
      expand(event.pointerType === 'mouse' && group ? group : pinned ? groupByName.get(pinned.group) : undefined);
      if (group) {
        if (!tip.hidden && active?.group === group.data.name) highlightGroup(group.data.name);
        else showGroupTip(group);
      }
      else if (pinned) show(pinned);
      else clearSelection();
    }
    plot.addEventListener('pointerenter',updateHover,{signal});
    plot.addEventListener('pointermove',updateHover,{signal});
    plot.addEventListener('pointerleave',() => {
      magnifyNearby();
      hoveredGroup = undefined;
      hoveredCluster = undefined;
      plot.style.cursor = '';
    },{signal});
    if (openGroup) plot.addEventListener('click',event => {
      const group = groupAt(event);
      if (group) exploreGroup(group);
    },{signal});
  }
  document.addEventListener('click',event => {
    if (event.target.closest('.researcher-network-node, .researcher-field-label, #researcher-network-legend button, #researcher-network-detail a, #researcher-network-tip')) return;
    if (pinned && !plot.contains(event.target)) return;
    if (focusedGroup && links.length && plot.contains(event.target) && coauthorLinkAt(event)) return;
    if (!coauthorCloseup && plot.contains(event.target)) {
      clearTimeout(researcherHintTimer);
      $('researcher-zoom-hint').hidden = true;
    }
    groupTip.hidden = true;
    if (active) clearSelection();
  },{signal});
  document.addEventListener('keydown',event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    groupTip.hidden = true;
    if (active) clearSelection();
  },{signal});
  paint();
  if (camera) {
    const group = hierarchy.children[0];
    const neighbors = coauthors.get(camera.selectedId);
    const focus = neighbors
      ? nodes.filter(node => node.id === camera.selectedId || neighbors.has(node.id))
      : nodes.filter(node => camera.ids.has(node.id));
    if (focus.length) {
      const left = d3.min(focus,node => node.x-node.r);
      const right = d3.max(focus,node => node.x+node.r);
      const top = d3.min(focus,node => node.y-node.r);
      const bottom = d3.max(focus,node => node.y+node.r);
      const fitScale = Math.min(5,width*.72/(right-left),height*.72/(bottom-top));
      const scale = Math.min(12,Math.max(camera.minimumScale ?? 1.25,fitScale));
      const original = geometry.get(group);
      const close = {
        x:width/2+(original.x-(left+right)/2)*scale+(camera.panX || 0),
        y:height/2+(original.y-(top+bottom)/2)*scale+(camera.panY || 0),
        r:original.r*scale
      };
      const from = camera.from || (camera.out ? close : original);
      const to = camera.out ? original : close;
      function updateCameraTabStops() {
        const view = geometry.get(group);
        for (const node of nodes) {
          const x = view.x+(node.x-original.x)*scale;
          const y = view.y+(node.y-original.y)*scale;
          node.button.tabIndex = x < 0 || x > width || y < 0 || y > height ? -1 : 0;
        }
      }
      let cameraMoving = true;
      lensMoving = true;
      const start = performance.now();
      function moveCamera(now) {
        const progress = reducedMotion ? 1 : Math.max(0,Math.min(1,(now-start)/440));
        const blend = 1-(1-progress)**3;
        geometry.set(group,{
          x:from.x+(to.x-from.x)*blend,
          y:from.y+(to.y-from.y)*blend,
          r:from.r+(to.r-from.r)*blend
        });
        camera.view = geometry.get(group);
        camera.scale = camera.view.r/original.r;
        paint();
        if (progress < 1) frame = requestAnimationFrame(moveCamera);
        else {
          cameraMoving = false;
          lensMoving = false;
          if (!camera.out) {
            updateCameraTabStops();
            updateCoauthorFocus();
          }
        }
      }
      moveCamera(start);
      const selected = nodes.find(node => node.id === camera.selectedId);
      if (selected) {
        pinned = selected;
        selected.button.setAttribute('aria-pressed','true');
        show(selected);
      }
      if (selected || coauthorCloseup) updateCoauthorFocus();
      if (!camera.out) {
        let drag;
        let suppressClick = false;
        plot.addEventListener('pointerdown',event => {
          if (!event.isPrimary || event.button !== 0 || cameraMoving) return;
          suppressClick = false;
          const rect = plot.getBoundingClientRect();
          drag = {id:event.pointerId,x:event.clientX,y:event.clientY,sx:width/rect.width,sy:height/rect.height};
        },{signal});
        plot.addEventListener('pointermove',event => {
          if (drag?.id !== event.pointerId) return;
          const dx = event.clientX-drag.x, dy = event.clientY-drag.y;
          if (!suppressClick && Math.hypot(dx,dy) < 5) return;
          if (!suppressClick) plot.setPointerCapture(event.pointerId);
          suppressClick = true;
          const view = geometry.get(group);
          view.x += dx*drag.sx;
          view.y += dy*drag.sy;
          camera.panX = (camera.panX || 0)+dx*drag.sx;
          camera.panY = (camera.panY || 0)+dy*drag.sy;
          drag.x = event.clientX;
          drag.y = event.clientY;
          paint();
        },{signal});
        for (const type of ['pointerup','pointercancel','lostpointercapture','pointerleave']) {
          plot.addEventListener(type,event => {
            if (drag?.id !== event.pointerId || (type === 'pointerleave' && plot.hasPointerCapture(event.pointerId))) return;
            drag = undefined;
            if (suppressClick) updateCameraTabStops();
          },{signal});
        }
        for (const type of ['click','dblclick']) {
          plot.addEventListener(type,event => {
            if (!suppressClick || !event.detail) return;
            event.stopImmediatePropagation();
          },{capture:true,signal});
        }
      }
    }
  }
  const enteringResearcher = nodes.find(node => node.id === zoomFrom?.researcherId);
  if (enteringResearcher) {
    pinned = enteringResearcher;
    pinned.button.setAttribute('aria-pressed','true');
    show(pinned);
    updateCoauthorFocus();
  }
  if (zoomFrom && !reducedMotion) {
    const {x,y,scale} = zoomFrom;
    const zoomingOut = scale > 1;
    if (enteringResearcher && zoomFrom.researcherBounds) {
      const button = enteringResearcher.button;
      const from = zoomFrom.researcherBounds;
      const to = button.getBoundingClientRect();
      const marker = document.createElement('span');
      marker.className = 'researcher-traveling-node';
      marker.setAttribute('aria-hidden','true');
      marker.style.left = `${to.left}px`;
      marker.style.top = `${to.top}px`;
      marker.style.width = `${to.width}px`;
      marker.style.height = `${to.height}px`;
      marker.style.backgroundColor = palette.get(category(enteringResearcher));
      document.body.append(marker);
      button.style.visibility = 'hidden';
      const dx = from.left+from.width/2-to.left-to.width/2;
      const dy = from.top+from.height/2-to.top-to.height/2;
      const flight = marker.animate([
        {transform:`translate(${dx}px,${dy}px) scale(${from.width/to.width})`},
        {transform:'none'}
      ],{duration:620,easing:'cubic-bezier(.16,.84,.25,1)',fill:'both'});
      function finishFlight() {
        marker.remove();
        button.style.visibility = '';
      }
      flight.finished.then(finishFlight,finishFlight);
      signal.addEventListener('abort',() => flight.cancel(),{once:true});
    }
    const zoom = plot.animate([
      {transform:`translate(${(x-.5)*100}%, ${(y-.5)*100}%) scale(${scale})`,opacity:.8,easing:'cubic-bezier(.16,.84,.25,1)'},
      {transform:`scale(${zoomingOut ? .985 : 1.035})`,opacity:1,offset:.78,easing:'ease-out'},
      {transform:'none',opacity:1}
    ],{duration:620});
    signal.addEventListener('abort',() => zoom.cancel(),{once:true});
  }
  if (motion) {
    const options = {duration,easing:'cubic-bezier(.22,.72,.25,1)'};
    const targets = nodes.map(node => node.button.getBoundingClientRect());
    const animations = [];
    nodes.forEach((node,index) => {
      const old = previous.get(node.id);
      const next = targets[index];
      if (!old || !next.width) return;
      const dx = old.x+old.width/2-next.x-next.width/2;
      const dy = old.y+old.height/2-next.y-next.height/2;
      animations.push(node.button.animate([
        {transform:`translate(-50%,-50%) translate(${dx}px,${dy}px) scale(${old.width/next.width})`},
        {transform:'translate(-50%,-50%)'}
      ],options));
    });
    transitioning = animations.length > 0;
    Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      transitioning = false;
    });
  }
  const groupById = new Map(nodes.map(node => [String(node.id),node.group]));
  const groupNumbers = new Map(hierarchy.children.map((group,index) => [group.data.name,index+1]));
  const legendNumbers = new Map();
  $('researcher-network-legend').replaceChildren(...colorFields.map(name => {
    const color = palette.get(name);
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const swatch = document.createElement('span');
    swatch.style.background = color;
    swatch.setAttribute('aria-hidden','true');
    if (focusedGroup) {
      item.append(swatch,name);
      return item;
    }
    const number = document.createElement('small');
    number.className = 'researcher-legend-number';
    number.textContent = groupNumbers.get(name);
    number.hidden = true;
    legendNumbers.set(name,number);
    button.append(swatch,number,name);
    for (const event of ['pointerenter','focus','click']) {
      button.addEventListener(event,() => showGroupTip(groupByName.get(name)));
    }
    item.append(button);
    return item;
  }));

  function placeLabels() {
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    if (!plotWidth || !plotHeight || (plotWidth === labelWidth && plotHeight === labelHeight)) return;
    labelWidth = plotWidth;
    labelHeight = plotHeight;
    const rectangles = [];
    labelConnectors = [];
    const bounds = nodes.map(node => ({
      x:node.x/width*plotWidth,y:node.y/height*plotHeight,r:node.r/width*plotWidth,
    }));
    function intersectsCircle(box,{x,y,r}) {
      const dx = x-Math.max(box.left,Math.min(x,box.right));
      const dy = y-Math.max(box.top,Math.min(y,box.bottom));
      return dx*dx+dy*dy < (r+1)**2;
    }
    for (const label of fieldLabels.children) {
      const name = label.dataset.group;
      const group = groupByName.get(name);
      const number = legendNumbers.get(name);
      const x = (group.x+16)/width*plotWidth;
      const y = (group.y+16)/height*plotHeight;
      const radius = group.r/width*plotWidth;
      setGroupLabel(label,name,mixedFields ? `Selected ${byAccount ? 'university' : 'field'} · ${name}` : name);
      if (byAccount) label.style.width = `${Math.min(160,group.r*1.8)/width*100}%`;
      label.classList.remove('researcher-number-label');
      if (!number) continue;
      number.hidden = true;

      function findPosition(rings, angles) {
        const w = label.offsetWidth, h = label.offsetHeight;
        for (const gap of rings) {
          for (const angle of angles) {
            const dx = Math.sin(angle), dy = -Math.cos(angle);
            const padding = Math.abs(dx)*w/2+Math.abs(dy)*h/2;
            const left = Math.max(2,Math.min(plotWidth-w-2,x+dx*(radius+padding+gap)-w/2));
            const top = Math.max(2,Math.min(plotHeight-h-2,y+dy*(radius+padding+gap)-h/2));
            const box = {left,top,right:left+w,bottom:top+h};
            if (!rectangles.some(other => box.left < other.right+2 && box.right+2 > other.left &&
                box.top < other.bottom+2 && box.bottom+2 > other.top) &&
                !bounds.some(node => intersectsCircle(box,node))) return box;
          }
        }
        return null;
      }

      const angles = [0,-0.35,0.35,-0.7,0.7,-1.1,1.1,-1.6,1.6,-2.2,2.2,Math.PI];
      let position = findPosition([0,5,10],angles);
      if (!position) {
        setGroupLabel(label,name,groupNumbers.get(name));
        label.classList.add('researcher-number-label');
        label.style.width = 'auto';
        number.hidden = false;
        const extraRings = Array.from({length:Math.ceil(plotWidth/10)},(_,i) => 42+i*10);
        const extraAngles = Array.from({length:36},(_,i) => i*Math.PI/18);
        position = findPosition([-3,1,5,9,14,20,27,35],angles) || findPosition(extraRings,extraAngles);
      }
      if (!position) {
        const w = label.offsetWidth, h = label.offsetHeight;
        let nearest = Infinity;
        for (let top = 2; top+h <= plotHeight-2; top += 3) {
          for (let left = 2; left+w <= plotWidth-2; left += 3) {
            const distance = (left+w/2-x)**2+(top+h/2-y)**2;
            if (distance >= nearest) continue;
            const box = {left,top,right:left+w,bottom:top+h};
            if (rectangles.some(other => box.left < other.right+2 && box.right+2 > other.left &&
                box.top < other.bottom+2 && box.bottom+2 > other.top) ||
                bounds.some(node => intersectsCircle(box,node))) continue;
            nearest = distance;
            position = box;
          }
        }
        if (!position) {
          const left = Math.max(2,Math.min(plotWidth-w-2,x-w/2));
          const top = Math.max(2,y-radius-h/2);
          position = {left,top,right:left+w,bottom:top+h};
        }
      }
      label.style.left = `${position.left}px`;
      label.style.top = `${position.top}px`;
      rectangles.push(position);
      const dx = (position.left+position.right)/2-x;
      const dy = (position.top+position.bottom)/2-y;
      const distance = Math.hypot(dx,dy);
      if (distance > radius+label.offsetHeight+5) {
        labelConnectors.push({
          group,
          fromX:(x+dx*radius/distance)/plotWidth*width,
          fromY:(y+dy*radius/distance)/plotHeight*height,
          toX:(x+dx)/plotWidth*width,
          toY:(y+dy)/plotHeight*height,
        });
      }
    }
    paint();
  }
  placeLabels();
  if (openGroup) expand();
  if (clusters.length) {
    const startDrift = setTimeout(() => { driftFrame = requestAnimationFrame(drift); },camera?.out ? 440 : 0);
    signal.addEventListener('abort',() => clearTimeout(startDrift),{once:true});
  }
  const resizeObserver = new ResizeObserver(placeLabels);
  resizeObserver.observe(plot);
  signal.addEventListener('abort',() => {
    resizeObserver.disconnect();
  },{once:true});
}

function initRecentResearchers(onGroupChange) {
  const list = $('dashboard-researchers-list');
  if (!list) return () => {};
  const status = $('dashboard-researchers-status');
  const more = $('dashboard-researchers-more');
  const browse = $('dashboard-researchers-browse');
  const pageSize = 6;
  let visible = pageSize;
  let version = 0;
  let matches = [];
  let researcherDateRange = '';
  let archive;
  let packingController;
  let grouping = 'field';
  let paperAuthors = [];
  const groupingControls = $('researcher-grouping');
  const groupFilter = $('researcher-group-filter');
  const coauthorFilter = $('researcher-coauthor-filter');
  const coauthorBack = $('researcher-coauthor-back');
  let coauthorGroups = [];
  let groupNeighbors = new Map();
  const navigation = $('researcher-group-navigation');
  const previousPage = $('researcher-group-prev');
  const nextPage = $('researcher-group-next');
  const pageStatus = $('researcher-group-page');
  let groupPage = 0;
  let paperResearcher;
  let paperPageResearchers;
  const search = $('researcher-search');
  const searchStatus = $('researcher-search-status');
  const chartQuery = $('researcher-chart-query');
  const chartResults = $('researcher-chart-results');
  const chartSearchStatus = $('researcher-chart-search-status');
  const clearHighlight = $('researcher-chart-clear');
  const markedResearchers = new Map();
  const markColors = ['#ffca43','#43d6ed','#ff82be','#8ce36c','#bca8ff'];
  const markedList = $('researcher-chart-marked');
  const normalize = value => value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase();
  function renderChartSearch() {
    const query = normalize(chartQuery.value.trim());
    const results = query ? matches.filter(({name}) => normalize(name).includes(query)) : [];
    const current = new Map(matches.filter(({id}) => markedResearchers.has(id)).map(researcher => [researcher.id,researcher]));
    const full = markedResearchers.size >= markColors.length;
    clearHighlight.hidden = !markedResearchers.size;
    chartSearchStatus.textContent = query
      ? results.length ? `${results.length.toLocaleString()} matches${results.length > 8 ? ' · showing first 8' : ''}` : 'No researchers match the current filters.'
      : markedResearchers.size ? `${markedResearchers.size} of ${markColors.length} highlighted` : '';
    if (full) chartSearchStatus.textContent += ' · Remove a highlight to add another.';
    markedList.replaceChildren(...[...markedResearchers].map(([id,{name,color}]) => {
      const item = document.createElement('li');
      const researcher = current.get(id);
      const star = document.createElement('span');
      star.className = 'researcher-mark-star';
      star.style.setProperty('--mark-color',color);
      star.textContent = '★';
      star.setAttribute('aria-hidden','true');
      const caption = document.createElement('span');
      caption.textContent = `${name} · ${researcher ? grouping === 'field' ? researcher.field : researcher.institutions[0] : 'Outside current filters'}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label',`Remove highlight for ${name}`);
      remove.addEventListener('click',() => {
        markedResearchers.delete(id);
        redrawAfterRemovingHighlight();
      });
      item.append(star,caption,remove);
      return item;
    }));
    markedList.hidden = !markedResearchers.size;
    chartResults.replaceChildren(...results.slice(0,8).map(researcher => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `${researcher.name} · ${researcher.institutions.join(' · ')}`;
      button.disabled = full || markedResearchers.has(researcher.id);
      button.addEventListener('click',() => {
        const usedColors = new Set([...markedResearchers.values()].map(mark => mark.color));
        markedResearchers.set(researcher.id,{name:researcher.name,color:markColors.find(color => !usedColors.has(color))});
        chartQuery.value = '';
        if (groupFilter.value && groupMembers(groupFilter.value).some(({id}) => id === researcher.id)) {
          updateCoauthorGroups();
          drawPacking(false,undefined,undefined,researcher.id);
        } else if (groupFilter.value) {
          groupFilter.value = '';
          changeGroup();
        } else {
          drawPacking();
        }
        chartQuery.focus({preventScroll:true});
      });
      item.append(button);
      return item;
    }));
    chartResults.hidden = !results.length;
  }
  chartQuery.addEventListener('input',renderChartSearch);
  chartQuery.addEventListener('keydown',event => {
    if (event.key === 'Enter' && chartResults.children.length === 1) chartResults.querySelector('button').click();
  });
  function redrawAfterRemovingHighlight() {
    drawPacking(false,undefined,coauthorFilter.value ? activeCamera : undefined);
    chartQuery.focus({preventScroll:true});
  }
  clearHighlight.addEventListener('click',() => {
    markedResearchers.clear();
    chartQuery.value = '';
    redrawAfterRemovingHighlight();
  });
  let fieldAuthors = new Map();
  function groupSeeds(group) {
    if (grouping === 'field') return fieldAuthors.get(group) || new Set();
    return new Set(matches.filter(researcher => researcher.institutions.includes(group)).map(researcher => researcher.id));
  }
  function groupMembers(group) {
    if (!group) return matches;
    const seeds = groupSeeds(group);
    const connected = new Set(seeds);
    for (const {authors} of paperAuthors) {
      if (authors.some(id => seeds.has(id))) for (const id of authors) connected.add(id);
    }
    return matches.filter(researcher => connected.has(researcher.id));
  }
  function updateGroups() {
    groupPage = 0;
    const counts = new Map();
    for (const researcher of matches) {
      if (grouping === 'field') continue;
      for (const name of researcher.institutions) counts.set(name,(counts.get(name) || 0)+1);
    }
    if (grouping === 'field') for (const [field,authors] of fieldAuthors) counts.set(field,authors.size);
    const all = grouping === 'account' ? 'All universities' : 'All research fields';
    groupFilter.replaceChildren(new Option(all,''), ...[...counts.keys()]
      .sort((a,b) => a.localeCompare(b))
      .map(name => new Option(`${name} (${counts.get(name).toLocaleString()})`,name)));
    updateCoauthorGroups();
  }
  function updateCoauthorGroups() {
    const members = groupFilter.value ? groupMembers(groupFilter.value) : [];
    const parent = new Map(members.map(member => [member.id,member.id]));
    groupNeighbors = new Map(members.map(member => [member.id,new Set()]));
    function root(id) {
      while (parent.get(id) !== id) {
        const next = parent.get(id);
        parent.set(id,parent.get(next));
        id = next;
      }
      return id;
    }
    for (const {authors} of paperAuthors) {
      const ids = [...new Set(authors.filter(id => parent.has(id)))];
      for (const id of ids.slice(1)) parent.set(root(id),root(ids[0]));
      for (const [index,id] of ids.entries()) {
        for (const other of ids.slice(index+1)) {
          groupNeighbors.get(id).add(other);
          groupNeighbors.get(other).add(id);
        }
      }
    }
    coauthorGroups = [...d3.group(members,member => root(member.id)).values()]
      .filter(group => group.length > 1)
      .sort((a,b) => b.length-a.length);
    coauthorFilter.replaceChildren(new Option('All researchers',''), ...coauthorGroups.map((group,index) =>
      new Option(`${group[0].name} and coauthors (${group.length})`,String(index))));
    coauthorFilter.parentElement.hidden = !coauthorGroups.length;
  }
  function orderGroupPages(members,pageSize) {
    if (members.length <= pageSize) return members;
    const degree = member => groupNeighbors.get(member.id).size;
    const connected = members.filter(degree).sort((a,b) => degree(b)-degree(a));
    const solo = members.filter(member => !degree(member));
    const pending = new Map(connected.map(member => [member.id,member]));
    const rank = new Map(connected.map((member,index) => [member.id,index]));
    const ordered = [];
    let seedIndex = 0;
    let soloIndex = 0;
    for (let start = 0; start < members.length; start += pageSize) {
      const end = Math.min(start+pageSize,members.length);
      const soloEnd = Math.round(end*solo.length/members.length);
      const connectedSlots = end-start-(soloEnd-soloIndex);
      const frontier = new Set();
      for (let slot = 0; slot < connectedSlots; slot++) {
        while (seedIndex < connected.length && !pending.has(connected[seedIndex].id)) seedIndex++;
        // Start each page with a highly connected researcher, then keep their coauthors nearby.
        let next = connected[seedIndex];
        if (frontier.size) {
          next = undefined;
          for (const candidate of frontier) {
            if (!next || rank.get(candidate.id) < rank.get(next.id)) next = candidate;
          }
        }
        ordered.push(next);
        pending.delete(next.id);
        frontier.delete(next);
        for (const id of groupNeighbors.get(next.id)) {
          if (pending.has(id)) frontier.add(pending.get(id));
        }
      }
      ordered.push(...solo.slice(soloIndex,soloEnd));
      soloIndex = soloEnd;
    }
    return ordered;
  }
  function drawPacking(animate = false, zoomFrom, camera, locateId = zoomFrom?.researcherId) {
    paperResearcher = matches.find(({id}) => id === zoomFrom?.researcherId);
    renderChartSearch();
    packingController?.abort();
    packingController = new AbortController();
    const group = groupFilter.value;
    const pageSize = matchMedia('(max-width:760px)').matches ? 96 : 240;
    const coauthorZoom = coauthorFilter.value !== '';
    coauthorBack.hidden = !group || !coauthorZoom;
    const seeds = group ? groupSeeds(group) : undefined;
    const members = group ? orderGroupPages(groupMembers(group)
      .sort((a,b) => Number(Boolean(seeds?.has(b.id)))-Number(Boolean(seeds?.has(a.id))) ||
        b.paperCount-a.paperCount || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),pageSize) : matches;
    if (locateId) {
      const index = members.findIndex(member => member.id === locateId);
      if (index !== -1) groupPage = Math.floor(index/pageSize);
    }
    if (coauthorZoom && camera) {
      const start = groupPage*pageSize;
      if (!members.slice(start,start+pageSize).some(member => camera.ids.has(member.id))) {
        groupPage = Math.floor(members.findIndex(member => camera.ids.has(member.id))/pageSize);
      }
    }
    const pages = Math.ceil(members.length/pageSize);
    groupPage = Math.max(0,Math.min(groupPage,pages-1));
    const start = groupPage*pageSize;
    const chartMatches = group ? members.slice(start,start+pageSize) : members;
    paperPageResearchers = group && pages > 1 ? new Set(chartMatches.map(member => member.id)) : undefined;
    const extras = group && !coauthorZoom
      ? members.filter(member => markedResearchers.has(member.id) && !chartMatches.includes(member))
      : [];
    navigation.hidden = !group;
    previousPage.hidden = nextPage.hidden = !group || coauthorZoom || pages < 2;
    pageStatus.hidden = !group || coauthorZoom || pages === 0;
    previousPage.disabled = coauthorZoom || groupPage === 0;
    nextPage.disabled = coauthorZoom || groupPage+1 >= pages;
    if (!pageStatus.hidden) {
      const range = `${(start+1).toLocaleString()}–${(start+chartMatches.length).toLocaleString()} of ${members.length.toLocaleString()} researchers`;
      pageStatus.textContent = pages > 1
        ? `${range} · Page ${groupPage+1} of ${pages}${extras.length ? ` · plus ${extras.length} highlighted` : ''}`
        : range;
    }
    const coauthorActions = new Map();
    if (group && coauthorZoom) {
      for (const member of chartMatches) {
        coauthorActions.set(member.id,() => zoomCoauthors(member.id,true));
      }
    } else if (group) {
      coauthorGroups.forEach((members,index) => {
        for (const member of members) coauthorActions.set(member.id,() => {
          coauthorFilter.value = String(index);
          zoomCoauthors(member.id);
          coauthorFilter.focus({preventScroll:true});
        });
      });
    }
    renderResearcherPacking([...chartMatches,...extras],paperAuthors,packingController.signal,grouping,animate,group ? null : (name,origin) => {
      groupFilter.value = name;
      changeGroup(true,origin);
      $('researcher-groups-back').focus({preventScroll:true});
    },zoomFrom,coauthorActions,camera,group,markedResearchers,researcher => {
      paperResearcher = researcher;
      syncGroupPapers();
    });
    syncGroupPapers();
  }
  function changeGroup(animate = false, zoomFrom) {
    groupPage = 0;
    updateCoauthorGroups();
    drawPacking(animate,zoomFrom);
    visible = pageSize;
    render();
  }
  function syncGroupPapers() {
    const group = groupFilter.value;
    const coauthors = coauthorFilter.value ? coauthorGroups[Number(coauthorFilter.value)] : undefined;
    const account = grouping === 'account' ? group : '';
    const unclassified = grouping === 'field' && group === 'Unclassified';
    const pageResearchers = !coauthors && !paperResearcher ? paperPageResearchers : undefined;
    let scope;
    if (account || unclassified || coauthors || paperResearcher || pageResearchers) {
      const label = paperResearcher ? `Researcher: ${paperResearcher.name}`
        : coauthors ? `Coauthor group: ${coauthors[0].name} and coauthors`
        : pageResearchers ? `Researchers on chart page ${groupPage+1}` : group;
      scope = {label,account,unclassified,key:JSON.stringify([
        grouping,group,coauthorFilter.value,paperResearcher?.id,pageResearchers && [...pageResearchers]
      ])};
      if (coauthors || paperResearcher || pageResearchers) {
        const ids = new Set(coauthors?.map(member => member.id));
        scope.dois = new Set(paperAuthors.filter(({authors}) =>
          (!paperResearcher || authors.includes(paperResearcher.id)) &&
          (!coauthors || authors.filter(id => ids.has(id)).length >= 2) &&
          (!pageResearchers || authors.some(id => pageResearchers.has(id)))
        ).map(({doi}) => doi.toLowerCase()));
      }
    }
    onGroupChange(grouping === 'field' && !unclassified ? group : '',scope);
  }
  let activeCamera;
  function zoomCoauthors(selectedId, deeper = false) {
    const members = coauthorFilter.value ? coauthorGroups[Number(coauthorFilter.value)] : undefined;
    const previous = activeCamera;
    activeCamera = members ? {ids:new Set(members.map(member => member.id)),selectedId} : undefined;
    if (activeCamera && deeper && previous?.view) {
      activeCamera.minimumScale = previous.scale*1.5;
      activeCamera.from = previous.view;
    }
    drawPacking(false,undefined,activeCamera || (previous && {...previous,out:true,from:previous.view}));
    if (activeCamera) delete activeCamera.from;
  }
  coauthorFilter.addEventListener('change',() => zoomCoauthors());
  function leaveCoauthorGroup() {
    coauthorFilter.value = '';
    zoomCoauthors();
    coauthorFilter.focus({preventScroll:true});
  }
  coauthorBack.addEventListener('click',leaveCoauthorGroup);
  $('researcher-network-plot').addEventListener('dblclick',event => {
    if (!groupFilter.value || event.target.closest('button')) return;
    event.preventDefault();
    if (coauthorFilter.value) leaveCoauthorGroup();
    else leaveChartGroup();
  });
  document.addEventListener('keydown',event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.repeat ||
        !groupFilter.value || $('researcher-network').hidden ||
        event.target.closest('input, textarea, [contenteditable], dialog[open]')) return;
    event.preventDefault();
    if (coauthorFilter.value) leaveCoauthorGroup();
    else leaveChartGroup();
  });
  groupFilter.addEventListener('change',() => changeGroup(false,{x:.5,y:.5,scale:groupFilter.value ? .68 : 1.22}));
  function leaveChartGroup() {
    groupFilter.value = '';
    changeGroup(false,{x:.5,y:.5,scale:1.22});
    groupFilter.focus({preventScroll:true});
  }
  $('researcher-groups-back').addEventListener('click',leaveChartGroup);
  previousPage.addEventListener('click',() => { groupPage--; drawPacking(); });
  nextPage.addEventListener('click',() => { groupPage++; drawPacking(); });
  matchMedia('(max-width:760px)').addEventListener('change',() => {
    if (matches.length) drawPacking(false,undefined,coauthorFilter.value ? activeCamera : undefined);
  });
  groupingControls.addEventListener('click',event => {
    const button = event.target.closest('[data-grouping]');
    if (!button || grouping === button.dataset.grouping) return;
    grouping = button.dataset.grouping;
    for (const option of groupingControls.querySelectorAll('button')) {
      option.setAttribute('aria-pressed',String(option === button));
    }
    const wasOverview = !groupFilter.value;
    updateGroups();
    drawPacking(wasOverview);
    visible = pageSize;
    render();
  });

  function render() {
    const query = normalize(search.value.trim());
    const scoped = groupMembers(groupFilter.value);
    browse.hidden = !scoped.length;
    status.textContent = scoped.length
      ? `${scoped.length.toLocaleString()} ${scoped.length === 1 ? 'researcher' : 'researchers'} · ${researcherDateRange} · Archived papers with OpenAlex author IDs`
      : `No linked OpenAlex authorship records for this selection · ${researcherDateRange}`;
    const results = query ? scoped.filter(({name,institutions}) =>
      [name,...institutions].some(value => normalize(value).includes(query))) : scoped;
    list.innerHTML = results.slice(0, visible).map(({name, institutions, published, doi, title}) =>
      `<li><strong>${esc(name)}</strong><span>${esc(institutions.join(' · '))}</span><a href="${esc(safeUrl(doi))}" target="_blank" rel="noopener noreferrer">${esc(title)}</a><time datetime="${esc(published)}">${esc(formatDate(published))}</time></li>`
    ).join('');
    searchStatus.textContent = results.length ? `${results.length.toLocaleString()} matching researchers` : 'No matching researchers.';
    more.hidden = visible >= results.length;
  }

  search.addEventListener('input',() => {
    visible = pageSize;
    render();
  });
  more.addEventListener('click', () => {
    const firstNew = visible;
    visible += pageSize;
    render();
    list.children[firstNew]?.querySelector('a').focus();
  });

  return async ({countries, account, from, to, topic, product}, dateRange) => {
    const request = ++version;
    packingController?.abort();
    visible = pageSize;
    matches = [];
    search.value = '';
    list.replaceChildren();
    browse.hidden = true;
    browse.open = false;
    $('researcher-network').hidden = true;
    more.hidden = true;
    status.textContent = 'Loading researchers…';
    try {
      archive ??= fetch('data/researchers.json', {signal:AbortSignal.timeout(15000)}).then(response => {
        if (!response.ok) throw new Error('Researcher data unavailable.');
        return response.json();
      }).catch(error => {
        archive = undefined;
        throw error;
      });
      const data = await archive;
      if (request !== version) return;
      const researchers = new Map();
      const matchedPapers = [];
      for (const [published, doi, title, authors, fields, products] of data.papers) {
        if ((from && published < from) || (to && published > to) ||
            (product && !products?.includes(product))) continue;
        const coauthors = new Set();
        for (const [id, name, affiliations] of authors) {
          const institutions = [...new Set(affiliations.filter(([university, country]) =>
            (!account || account === university) && (!countries.length || countries.includes(country))
          ).map(([university]) => university))];
          if (!institutions.length || coauthors.has(id)) continue;
          coauthors.add(id);
          if (!researchers.has(id)) researchers.set(id,{id,name,institutions,published,doi,title,paperCount:0,fields:new Map()});
          const researcher = researchers.get(id);
          researcher.paperCount++;
          for (const field of fields || []) researcher.fields.set(field,(researcher.fields.get(field) || 0)+1);
        }
        matchedPapers.push({authors:[...coauthors],doi,title});
      }
      matches = [...researchers.values()];
      fieldAuthors = new Map();
      for (const researcher of matches) {
        researcher.field = [...researcher.fields.keys()].sort((a,b) =>
          researcher.fields.get(b)-researcher.fields.get(a) || a.localeCompare(b))[0] || 'Unclassified';
        for (const field of researcher.fields.size ? researcher.fields.keys() : ['Unclassified']) {
          if (!fieldAuthors.has(field)) fieldAuthors.set(field,new Set());
          fieldAuthors.get(field).add(researcher.id);
        }
      }
      paperAuthors = matchedPapers;
      if (topic) {
        grouping = 'field';
        for (const button of groupingControls.querySelectorAll('button')) {
          button.setAttribute('aria-pressed',String(button.dataset.grouping === grouping));
        }
        if (!fieldAuthors.has(topic)) fieldAuthors.set(topic,new Set());
      }
      updateGroups();
      groupFilter.value = topic || '';
      updateCoauthorGroups();
      drawPacking(false,topic ? {x:.5,y:.5,scale:.68} : undefined);
      researcherDateRange = dateRange;
      render();
    } catch {
      if (request === version) status.textContent = 'Researcher data is temporarily unavailable.';
    }
  };
}

function initUniversityDashboard() {
  const updateResearchers = initRecentResearchers((field,scope) => {
    const scopeChanged = researcherPaperScope?.key !== scope?.key;
    researcherPaperScope = scope;
    if (selectedField !== field) {
      selectedField = field;
      render(true,false);
    }
    if (scopeChanged) changed();
  });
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
  let activeMonths = [], archiveDistribution;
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

  function refillUniversityOptions(sync) {
    const names = meta.universities.filter(name => {
      const codes = universityCountries(name);
      return country.value === 'other' ? !codes.length : codes.includes(country.value);
    });
    const placeholder = country.value === 'other' ? 'Select a university' : 'All universities';
    university.replaceChildren(new Option(placeholder,''),
      ...names.map(name => new Option(name,name)));
    university.disabled = !names.length;
    load(sync);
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

  async function dashboardFromArchive(selection) {
    const rows = matching((await archive()).papers, selection);
    const published = new Map(), fields = new Map();
    function tally(bucket,key,labels,row) {
      if (!bucket.has(key)) bucket.set(key,{...labels,papers:0,matlab:0,simulink:0});
      const counts = bucket.get(key);
      counts.papers++;
      counts.matlab += Number(row.products.includes('MATLAB'));
      counts.simulink += Number(row.products.includes('Simulink'));
    }
    for (const row of rows) {
      const month = row.publication_date.slice(0,7);
      tally(published,month,{month},row);
      for (const field of new Set(row.fields)) {
        tally(fields,JSON.stringify([month,field]),{month,field},row);
      }
    }
    return {published:[...published.values()].sort((a,b)=>a.month.localeCompare(b.month)),
      field_months:{published:[...fields.values()]}};
  }

  function applyDashboardFilters(sync, refreshResearchers) {
    const {account, countries:selection} = scope();
    let from = '', to = '';
    if((period.value !== 'all' || selectedInterval) && activeMonths.length) {
      from = activeMonths[0] + '-01';
      const end = monthOffset(monthDate(activeMonths.at(-1)),1);
      end.setUTCDate(0);
      to = end.toISOString().slice(0,10);
    }
    const next = {countries:selection,account,topic:selectedField,product:products[metric],from,to,rolling_days:0};
    if (refreshResearchers) {
      if (researcherPaperScope) {
        researcherPaperScope = undefined;
        if (sync) changed();
      }
      updateResearchers(next,$('dashboard-period-label').textContent);
    }
    if(!sync || JSON.stringify(next) === JSON.stringify(paperScope) && view === 'all' && !Object.keys(discoveryWindow).length) return;
    paperScope = next;
    view = 'all';
    setDiscoveryWindow();
    changed();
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
      ...interval, papers:interval.months.reduce((total,key) => total+(rows.get(key)?.[metric] || 0),0),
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

  function render(sync = true, refreshResearchers = true) {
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
    renderFields([...fields.values()]);
    const paperCount = selectedField ? fields.get(selectedField)[metric]
      : activeMonths.reduce((total,key) => total+(rows.get(key)?.[metric] || 0),0);
    $('dashboard-paper-count').textContent = count.format(paperCount);
    $('dashboard-field-count').textContent = count.format([...fields.values()].filter(row => row[metric] > 0).length);
    const from = fullMonth.format(monthDate(activeMonths[0]));
    const to = fullMonth.format(monthDate(activeMonths.at(-1)));
    $('dashboard-period-label').textContent = from === to ? from : `${from} – ${to}`;
    renderTrend(intervals,rows);
    applyDashboardFilters(sync,refreshResearchers);
  }

  function clearSelection() {
    selectedInterval = selectedField = '';
  }

  async function load(sync = true) {
    const version = ++requestVersion;
    const selection = scope();
    const ready = country.value !== 'other' || Boolean(selection.account);
    if (sync && (paperScope.account !== selection.account ||
        paperScope.countries.join(',') !== selection.countries.join(','))) {
      paperScope = {...paperScope,...selection,topic:''};
      researcherPaperScope = undefined;
      view = 'all';
      setDiscoveryWindow();
      changed();
    }
    results.hidden = retry.hidden = period.disabled = true;
    status.hidden = false;
    status.textContent = ready ? 'Loading research activity…' : 'Choose a university to see its research activity.';
    if(!ready) return;
    try {
      let data;
      if(!country.value) {
        if(!archiveDistribution) {
          const response = await fetch('data/dashboard.json', {cache:'no-cache', signal:AbortSignal.timeout(15000)});
          if(!response.ok) throw new Error('Archive distribution unavailable.');
          archiveDistribution = await response.json();
        }
        data = archiveDistribution;
      } else {
        try {
          const response = await searchResponse('/api/university', {...selection,sort:'date_desc'});
          data = await response.json();
        } catch {
          data = await dashboardFromArchive(selection);
        }
        if (data.published.some(row => !Number.isInteger(row.matlab) || !Number.isInteger(row.simulink))) {
          const monthly = new Map(data.published.map(row => [row.month,{...row,matlab:0,simulink:0}]));
          for (const row of (await archive()).papers) {
            if (selection.account && !row.universities.includes(selection.account) ||
                selection.countries.length && !row.countries.some(code => selection.countries.includes(code))) continue;
            const month = monthly.get(row.publication_date.slice(0,7));
            if (!month) continue;
            month.matlab += Number(row.products.includes('MATLAB'));
            month.simulink += Number(row.products.includes('Simulink'));
          }
          data.published = [...monthly.values()];
        }
      }
      if(version !== requestVersion) return;
      dashboard = data;
      clearSelection();
      updatePeriods();
      render(sync);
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
  country.addEventListener('change',() => refillUniversityOptions(true));
  university.addEventListener('change',() => load());
  period.addEventListener('change',() => {clearSelection(); render();});
  retry.addEventListener('click',() => load());
  $('dashboard-clear-month').addEventListener('click',() => {clearSelection(); render(); monthList.querySelector('button').focus();});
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
  country.value = '';
  period.value = 'all';
  refillUniversityOptions(false);
  return () => {
    country.value = '';
    period.value = 'all';
    metric = 'papers';
    metrics.querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.metric === metric)));
    refillUniversityOptions(false);
  };
}

async function init() {
  for (const toggle of document.querySelectorAll('.section-toggle')) {
    const body = $(toggle.getAttribute('aria-controls'));
    toggle.addEventListener('click',() => {
      body.hidden = !body.hidden;
      toggle.setAttribute('aria-expanded',String(!body.hidden));
    });
  }
  let restored={};
  try {
    const previous=new URLSearchParams(location.search).get('filters');
    const saved=JSON.parse(previous || sessionStorage.getItem('pfinder-filters') || '{}');
    if(saved && typeof saved==='object' && !Array.isArray(saved)) {
      // The dashboard starts at All countries and All time on each page load.
      const {query, sort, first, corresponding, semantic} = saved;
      restored = previous ? saved : {query, sort, first, corresponding, semantic};
    }
  } catch {}
  history.replaceState(null,'',location.pathname);
  document.querySelectorAll('a[href^="#"]').forEach(link=>link.addEventListener('click',event=>{
    const target=document.getElementById(link.getAttribute('href').slice(1));
    if(target) {event.preventDefault(); target.scrollIntoView({behavior:'smooth'});}
  }));
  meta=await searchMetadata();
  $('semantic-controls').hidden = !meta.semantic_url;
  const completed=new Date(meta.collection?.completed_at || '');
  $('last-refreshed').textContent=Number.isNaN(completed.getTime())?'Last refreshed: not available.':'Last refreshed: '+new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Seoul',year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true}).format(completed)+' KST';
  $('archive-date-coverage').textContent=meta.archive_publication_start?'Archived papers published: '+formatDate(meta.archive_publication_start)+' to '+formatDate(meta.archive_publication_end):'No publication dates available in the archive.';
  restore(restored);
  const resetDashboard = initUniversityDashboard();
  for(const id of ['sort','first','corresponding']) $(id).addEventListener('change',changed);
  let usingGuideExample = false;
  $('query').addEventListener('input',event=>{
    usingGuideExample = false;
    if (!event.isComposing) submitSearch($('semantic-mode').checked ? 650 : 200);
  });
  $('query').addEventListener('compositionend',()=>submitSearch($('semantic-mode').checked ? 650 : 200));
  function submitSearch(delay) {
    semanticQuery = $('semantic-mode').checked ? $('query').value.trim() : '';
    changed(delay);
  }
  const suggestion = $('paper-suggestion');
  const paperLink = $('paper-suggestion-link');
  $('suggest-paper').addEventListener('click',()=>suggestion.showModal());
  $('paper-suggestion-close').addEventListener('click',()=>suggestion.close());
  paperLink.addEventListener('input',()=>paperLink.setCustomValidity(''));
  $('paper-suggestion-form').addEventListener('submit',event=>{
    event.preventDefault();
    const reference = paperLink.value.trim();
    const doi = reference.replace(/^doi:\s*/i,'');
    const isDoi = /^10\.\d{4,9}\/\S+$/i.test(doi);
    const url = URL.canParse(reference) ? new URL(reference) : null;
    if (!isDoi && !(url && ['https:','http:'].includes(url.protocol) && !url.username && !url.password)) {
      paperLink.setCustomValidity('Enter a DOI or an HTTP(S) link to the paper.');
      paperLink.reportValidity();
      return;
    }
    const note = $('paper-suggestion-note').value.trim();
    const link = isDoi ? 'https://doi.org/' + doi : url.href;
    const message = 'Paper: ' + link + (note ? '\r\n\r\nMATLAB or Simulink mention: ' + note : '');
    window.location.href = 'mailto:angeloyeo@gmail.com?subject=PFinder%20paper%20suggestion&body=' + encodeURIComponent(message);
  });
  const guide = $('semantic-guide');
  const guideExample = 'Studies that simulate battery cooling in electric vehicles';
  const guideSteps = [
    'Describe the studies you want to find in a sentence. PFinder looks for papers related to the meaning of your request.',
    'Include the system, method, or application you care about. Your current country, university, and date filters still apply.',
    `Try this example: “${guideExample}.” Select Try example to run the search.`
  ];
  let guideStep = 0;
  function showGuideStep(step) {
    guideStep = step;
    $('semantic-guide-step').textContent = guideSteps[step];
    $('semantic-guide-prev').disabled = step === 0;
    $('semantic-guide-next').disabled = step === guideSteps.length-1;
    $('semantic-guide-try').hidden = step !== guideSteps.length-1;
  }
  $('semantic-help').addEventListener('click',() => {
    showGuideStep(0);
    guide.showModal();
  });
  $('semantic-guide-prev').addEventListener('click',() => showGuideStep(guideStep-1));
  $('semantic-guide-next').addEventListener('click',() => {
    showGuideStep(guideStep+1);
    if (!$('semantic-guide-try').hidden) $('semantic-guide-try').focus();
  });
  $('semantic-guide-try').addEventListener('click',() => {
    $('semantic-mode').checked = true;
    $('query').value = guideExample;
    usingGuideExample = true;
    updateSearchMode();
    submitSearch();
    guide.close();
    $('query').focus();
  });
  $('semantic-mode').addEventListener('change',()=>{
    if (!$('semantic-mode').checked && usingGuideExample) {
      $('query').value = '';
      usingGuideExample = false;
    }
    updateSearchMode();
    submitSearch();
  });
  $('query').addEventListener('keydown',event=>{
    if (event.key === 'Enter' && !event.isComposing && $('semantic-mode').checked) submitSearch();
  });
  $('reset').addEventListener('click',()=>{usingGuideExample = false; restore({}); resetDashboard(); changed();});
  $('clear-discovery-filter').addEventListener('click',()=>{setDiscoveryWindow(); changed();});
  for (const suffix of ['', '-top']) {
    $(`previous${suffix}`).addEventListener('click',()=>{page--; search();});
    $(`next${suffix}`).addEventListener('click',()=>{page++; search();});
  }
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
  await search();
}
init().catch(error=>{
  $('archive-date-coverage').textContent='Publication dates could not be loaded.';
  $('last-refreshed').textContent='Last refresh time could not be loaded.';
  $('result-count').textContent='Research is temporarily unavailable';
  $('search-error').textContent=error.message; $('search-error').hidden=false;
});
