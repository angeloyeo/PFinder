const $ = id => document.getElementById(id);
const esc = value => String(value || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function safeUrl(value) { try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) ? u.href : ''; } catch { return ''; } }
const csrf = document.querySelector('meta[name=csrf-token]').content;
let meta, page = 1, view = 'all', total = 0, searchVersion = 0, pageSize = 6, debounce, toastTimer;
let archivePromise;
let discoveryWindow = {};
let paperScope;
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
function formatDate(value) {
  if(!value) return '';
  return new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'UTC'}).format(new Date(value+'T00:00:00Z'));
}

function filters() {
  return {...paperScope, ...discoveryWindow, query:$('query').value, first:$('first').checked,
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
  values.push(f.view==='recent' ? 'Published in the last 3 months' : 'All verified papers');
  return values.join(' · ');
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
function showAppliedFilters(f) {
  const labels = [
    ...f.countries.map(countryName), f.account, f.topic, f.product,
    f.from && f.to ? `Published ${formatDate(f.from)} to ${formatDate(f.to)}`
      : f.from ? `Published from ${formatDate(f.from)}` : f.to ? `Published through ${formatDate(f.to)}` : '',
    f.rolling_days ? `Last ${f.rolling_days} days` : '',
    f.first ? 'First author' : '',
    f.corresponding ? 'Corresponding author' : '',
  ].filter(Boolean);
  const applied = $('applied-filters');
  applied.replaceChildren(...labels.map(label => {
    const chip = document.createElement('span');
    chip.textContent = label;
    return chip;
  }));
  applied.hidden = !labels.length;
}

async function search() {
  const version=++searchVersion;
  $('search-error').hidden=true;
  $('result-count').textContent='Finding papers…';
  try {
    const f=filters();
    if(f.from && f.to && f.from>f.to) throw new Error('Publication date from must be on or before publication date to.');
    showAppliedFilters(f);
    const result=await searchPapers(f,page);
    if(version!==searchVersion) return;
    total=result.total; pageSize=result.page_size;
    updateRss(f);
    $('papers').innerHTML=result.papers.map((row,i)=>card(row,(page-1)*pageSize+i+1)).join('');
    $('empty').hidden=total>0;
    $('result-count').textContent=`${total.toLocaleString()} ${total===1?'paper':'papers'} in this view`;
    $('view-description').hidden = view !== 'recent';
    $('view-description').textContent = view === 'recent' ? 'Published '+formatDate(recentPublicationWindow().from)+' to '+formatDate(recentPublicationWindow().to) : '';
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
function changed() { page=1; searchVersion++; clearTimeout(debounce); debounce=setTimeout(search,200); }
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
  $('sort').value = text('sort') || 'date_desc';
  for(const id of ['first','corresponding']) $(id).checked = f[id] === true;
  view = ['recent','latest'].includes(f.view) ? 'recent' : 'all';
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

function renderResearcherPacking(researchers, paperAuthors, signal, grouping, animate) {
  const network = $('researcher-network');
  network.hidden = !researchers.length;
  if (network.hidden) return;

  const ranked = [...researchers].sort((a,b) => b.paperCount - a.paperCount);
  const byField = new Map();
  for (const researcher of ranked) {
    if (!byField.has(researcher.field)) byField.set(researcher.field,[]);
    byField.get(researcher.field).push(researcher);
  }
  const limit = 240;
  const selected = [...byField.values()].flatMap(group => group.slice(0,6)).slice(0,limit);
  const included = new Set(selected.map(researcher => researcher.id));
  selected.push(...ranked.filter(researcher => !included.has(researcher.id)).slice(0,limit-selected.length));
  const byAccount = grouping === 'account';
  const nodeLayer = $('researcher-network-nodes');
  const duration = 680;
  const motion = animate && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const previous = new Map();
  if (motion) {
    for (const button of nodeLayer.children) {
      const {left,top,width,height,backgroundColor} = getComputedStyle(button);
      previous.set(button.dataset.researcher,{left,top,width,height,backgroundColor});
    }
  }
  const canvas = $('researcher-network-lines');
  const {width, height} = canvas;
  const nodes = selected.map(researcher => ({...researcher,group:byAccount ? researcher.institutions[0] : researcher.field}));
  const fields = [...new Set(nodes.map(node => node.group))].sort();
  const catalog = [...new Set([...(byAccount ? meta.universities : [...meta.fields,'Unclassified']),...fields])];
  const fieldColors = ['#e56e34','#4b6d8a','#4e7666','#755f8a','#a95d54','#547c87','#806632','#5269a2','#88677a','#36807b','#825d49','#7a7848'];
  const indexColor = index => fieldColors[index] ||
    `hsl(${Math.round(index*137.508)%360} 33% ${[38,48,53][index%3]}%)`;
  const palette = new Map(fields.map(field => [field,indexColor(catalog.indexOf(field))]));
  const context = canvas.getContext('2d');
  const plot = $('researcher-network-plot');
  plot.classList.toggle('researcher-account-plot',byAccount && fields.length > 40);
  plot.setAttribute('aria-label',byAccount ? 'Researchers grouped by university' : 'Researchers grouped by research field');
  $('researcher-legend').open = false;
  $('researcher-legend-heading').textContent = byAccount ? 'University legend' : 'Research field legend';
  $('researcher-network-legend').setAttribute('aria-label',byAccount ? 'Universities' : 'Research fields');
  $('researcher-grouping-description').textContent = byAccount
    ? 'Researchers are grouped by university affiliation on their latest matching paper. Circle area represents the number of matching papers.'
    : 'Researchers are grouped by research field. Circle area represents the number of matching papers.';
  let active = null;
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
    groupTip.hidden = false;
    tip.hidden = true;

  }

  const fieldLabels = $('researcher-field-labels');
  fieldLabels.replaceChildren(...hierarchy.children.map(group => {
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'researcher-field-label';
    label.textContent = group.data.name;
    label.setAttribute('aria-label',`About ${group.data.name}`);
    if (byAccount) {
      label.classList.add('researcher-account-label');
      label.style.width = `${Math.min(160,group.r*1.8)/width*100}%`;
    }
    label.style.left = `${(group.x+16)/width*100}%`;
    label.style.top = `${(group.y-group.r+16)/height*100}%`;
    label.style.setProperty('--field-color',palette.get(group.data.name));
    label.dataset.group = group.data.name;
    for (const event of ['pointerenter','focus','click']) {
      label.addEventListener(event,() => showGroupTip(group));
    }
    for (const event of ['pointerleave','blur']) {
      label.addEventListener(event,() => { groupTip.hidden = true; });
    }
    return label;
  }));
  for (const leaf of hierarchy.leaves()) {
    Object.assign(leaf.data,{x:leaf.x+16,y:leaf.y+16,r:leaf.r});
  }

  let labelConnectors = [];
  function paint() {
    context.clearRect(0,0,width,height);
    for (const group of hierarchy.children) {
      const color = palette.get(group.data.name);
      context.beginPath();
      context.arc(group.x+16,group.y+16,group.r,0,2*Math.PI);
      context.fillStyle = color;
      context.globalAlpha = 0.1;
      context.fill();
      context.globalAlpha = 0.5;
      context.strokeStyle = color;
      context.lineWidth = 1;
      context.stroke();
      context.globalAlpha = 1;
    }
    context.strokeStyle = '#8898a6';
    context.lineWidth = 0.7;
    context.beginPath();
    for (const {fromX,fromY,toX,toY} of labelConnectors) {
      context.moveTo(fromX,fromY);
      context.lineTo(toX,toY);
    }
    context.stroke();
    for (const node of nodes) {
      node.button.style.left = `${node.x/width*100}%`;
      node.button.style.top = `${node.y/height*100}%`;
      node.button.classList.toggle('network-muted',Boolean(active && active.group !== node.group));
    }

  }

  const detail = $('researcher-network-detail');
  const overview = `Showing ${nodes.length} of ${researchers.length.toLocaleString()} researchers, across ${fields.length} ${byAccount ? 'universities' : 'research fields'}.`;
  detail.textContent = overview;
  function clearSelection() {
    pinned = active = null;
    tip.hidden = true;
    detail.textContent = overview;
    for (const node of nodes) node.button.setAttribute('aria-pressed','false');
    paint();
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
    latest.textContent = `${formatDate(node.published)} · ${node.title}`;
    const collaboration = document.createElement('span');
    const count = coauthors.get(node.id).size;
    collaboration.textContent = count ? `${count} ${count === 1 ? 'coauthor' : 'coauthors'} shown` : 'No coauthors shown';
    tip.replaceChildren(name,affiliation,context,latest,collaboration);
    tip.hidden = false;
    paint();
    const title = document.createElement('strong');
    title.textContent = node.name;
    const link = document.createElement('a');
    link.href = safeUrl(node.doi);
    link.textContent = node.title;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    detail.replaceChildren(title, ` · ${node.institutions.join(' · ')} · ${node.field} · ${node.paperCount} ${node.paperCount === 1 ? 'paper' : 'papers'} · Latest: `, link, ` (${formatDate(node.published)})`);
    const papers = sharedPapers.get(node.id);
    if (papers.size) {
      const shared = document.createElement('span');
      shared.className = 'researcher-shared-papers';
      shared.append(papers.size === 1 ? 'Shared paper: ' : 'Shared papers: ');
      for (const [doi,title] of papers) {
        const evidence = document.createElement('a');
        evidence.href = safeUrl(doi);
        evidence.textContent = title;
        evidence.target = '_blank';
        evidence.rel = 'noopener noreferrer';
        if (shared.lastChild.nodeType !== Node.TEXT_NODE) shared.append(' · ');
        shared.append(evidence);
      }
      detail.append(shared);
    }
  }
  nodeLayer.replaceChildren(...nodes.map(node => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'researcher-network-node';
    button.style.width = button.style.height = `${node.r*2/width*100}%`;
    button.style.backgroundColor = palette.get(node.group);
    button.dataset.researcher = node.id;
    node.button = button;
    button.setAttribute('aria-label',`${node.name}, ${node.field}, ${node.paperCount} ${node.paperCount === 1 ? 'paper' : 'papers'}`);
    button.setAttribute('aria-pressed','false');
    for (const event of ['pointerenter','focus']) button.addEventListener(event,() => show(node));
    button.addEventListener('click',() => {
      if (pinned === node) {
        clearSelection();
        return;
      }
      pinned?.button.setAttribute('aria-pressed','false');
      pinned = node;
      button.setAttribute('aria-pressed','true');
      show(node);
    });
    for (const event of ['pointerleave','blur']) button.addEventListener(event,() => {
      if (active === node) {
        if (pinned) show(pinned);
        else clearSelection();
      }
    });
    return button;
  }));
  plot.addEventListener('pointerleave',() => {
    if (!pinned && active) clearSelection();
  },{signal});
  document.addEventListener('click',event => {
    if (event.target.closest('.researcher-network-node, .researcher-field-label, #researcher-network-legend button, #researcher-network-detail a')) return;
    groupTip.hidden = true;
    if (active) clearSelection();
  },{signal});
  document.addEventListener('keydown',event => {
    if (event.key !== 'Escape') return;
    groupTip.hidden = true;
    if (active) clearSelection();
  },{signal});
  paint();
  if (motion) {
    const options = {duration,easing:'cubic-bezier(.22,.72,.25,1)'};
    const targets = nodes.map(node => {
      const {left,top,width,height,backgroundColor} = getComputedStyle(node.button);
      return {left,top,width,height,backgroundColor};
    });
    nodes.forEach((node,index) => {
      const old = previous.get(node.id);
      if (old) node.button.animate([old,targets[index]],options);
    });
    for (const layer of [canvas,fieldLabels]) {
      layer.getAnimations().forEach(animation => animation.cancel());
      layer.animate([{opacity:0},{opacity:1}],options);
    }
  }
  const groupByName = new Map(hierarchy.children.map(group => [group.data.name,group]));
  const groupNumbers = new Map(hierarchy.children.map((group,index) => [group.data.name,index+1]));
  const legendNumbers = new Map();
  $('researcher-network-legend').replaceChildren(...[...palette].map(([name,color]) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const swatch = document.createElement('span');
    swatch.style.background = color;
    swatch.setAttribute('aria-hidden','true');
    const number = document.createElement('small');
    number.className = 'researcher-legend-number';
    number.textContent = groupNumbers.get(name);
    number.hidden = true;
    legendNumbers.set(name,number);
    button.append(swatch,number,name);
    for (const event of ['pointerenter','focus','click']) {
      button.addEventListener(event,() => showGroupTip(groupByName.get(name)));
    }
    for (const event of ['pointerleave','blur']) {
      button.addEventListener(event,() => { groupTip.hidden = true; });
    }
    item.append(button);
    return item;
  }));

  function placeLabels() {
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    if (!plotWidth || !plotHeight) return;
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
      label.textContent = name;
      if (byAccount) label.style.width = `${Math.min(160,group.r*1.8)/width*100}%`;
      label.classList.remove('researcher-number-label');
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
        label.textContent = groupNumbers.get(name);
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
  const resizeObserver = new ResizeObserver(placeLabels);
  resizeObserver.observe(plot);
  signal.addEventListener('abort',() => resizeObserver.disconnect(),{once:true});
}

function initRecentResearchers() {
  const list = $('dashboard-researchers-list');
  if (!list) return () => {};
  const status = $('dashboard-researchers-status');
  const more = $('dashboard-researchers-more');
  const browse = $('dashboard-researchers-browse');
  const pageSize = 6;
  let visible = pageSize;
  let version = 0;
  let matches = [];
  let archive;
  let packingController;
  let grouping = 'field';
  let paperAuthors = [];
  const groupingControls = $('researcher-grouping');
  function drawPacking(animate = false) {
    packingController?.abort();
    packingController = new AbortController();
    renderResearcherPacking(matches,paperAuthors,packingController.signal,grouping,animate);
  }
  groupingControls.addEventListener('click',event => {
    const button = event.target.closest('[data-grouping]');
    if (!button || grouping === button.dataset.grouping) return;
    grouping = button.dataset.grouping;
    for (const option of groupingControls.querySelectorAll('button')) {
      option.setAttribute('aria-pressed',String(option === button));
    }
    drawPacking(true);
  });

  function render() {
    list.innerHTML = matches.slice(0, visible).map(({name, institutions, published, doi, title}) =>
      `<li><strong>${esc(name)}</strong><span>${esc(institutions.join(' · '))}</span><a href="${esc(safeUrl(doi))}" target="_blank" rel="noopener noreferrer">${esc(title)}</a><time datetime="${esc(published)}">${esc(formatDate(published))}</time></li>`
    ).join('');
    more.hidden = visible >= matches.length;
  }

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
            (topic && !fields?.includes(topic)) || (product && !products?.includes(product))) continue;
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
      for (const researcher of matches) {
        researcher.field = [...researcher.fields.keys()].sort((a,b) =>
          researcher.fields.get(b)-researcher.fields.get(a) || a.localeCompare(b))[0] || 'Unclassified';
      }
      paperAuthors = matchedPapers;
      drawPacking();
      browse.hidden = !matches.length;
      status.textContent = matches.length
        ? `${matches.length.toLocaleString()} ${matches.length === 1 ? 'researcher' : 'researchers'} · ${dateRange} · Verified papers with OpenAlex author IDs`
        : `No researchers with verified publications and OpenAlex author IDs for this selection · ${dateRange}`;
      render();
    } catch {
      if (request === version) status.textContent = 'Researcher data is temporarily unavailable.';
    }
  };
}

function initUniversityDashboard() {
  const updateResearchers = initRecentResearchers();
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

  function applyDashboardFilters(sync) {
    const {account, countries:selection} = scope();
    let from = '', to = '';
    if((period.value !== 'all' || selectedInterval) && activeMonths.length) {
      from = activeMonths[0] + '-01';
      const end = monthOffset(monthDate(activeMonths.at(-1)),1);
      end.setUTCDate(0);
      to = end.toISOString().slice(0,10);
    }
    const next = {countries:selection,account,topic:selectedField,product:products[metric],from,to,rolling_days:0};
    updateResearchers(next,$('dashboard-period-label').textContent);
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

  function render(sync = true) {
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
    renderTrend(intervals,rows);
    renderFields([...fields.values()]);
    applyDashboardFilters(sync);
  }

  function clearSelection() {
    selectedInterval = selectedField = '';
  }

  async function load(sync = true) {
    const version = ++requestVersion;
    const selection = scope();
    const ready = country.value !== 'other' || Boolean(selection.account);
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
        const response = await searchResponse('/api/university', {...selection,sort:'date_desc'});
        data = await response.json();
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
  let restored={};
  try {
    const previous=new URLSearchParams(location.search).get('filters');
    const saved=JSON.parse(previous || sessionStorage.getItem('pfinder-filters') || '{}');
    if(saved && typeof saved==='object' && !Array.isArray(saved)) {
      // The dashboard starts at All countries and All time on each page load.
      const {query, sort, first, corresponding} = saved;
      restored = previous ? saved : {query, sort, first, corresponding};
    }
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
  restore(restored);
  const resetDashboard = initUniversityDashboard();
  for(const id of ['query','sort','first','corresponding']) $(id).addEventListener(id==='query'?'input':'change',changed);
  $('reset').addEventListener('click',()=>{restore({}); resetDashboard(); changed();});
  $('clear-discovery-filter').addEventListener('click',()=>{setDiscoveryWindow(); changed();});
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
  await search();
}
init().catch(error=>{
  $('archive-date-coverage').textContent='Publication dates could not be loaded.';
  $('last-refreshed').textContent='Last refresh time could not be loaded.';
  $('result-count').textContent='Research is temporarily unavailable';
  $('search-error').textContent=error.message; $('search-error').hidden=false;
});
