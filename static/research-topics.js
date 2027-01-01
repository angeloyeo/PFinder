/* global d3 */
let researchTopicArchive;
function loadResearchTopicArchive(priority = 'auto') {
  const revision = meta.source_revision;
  const url = revision ? `data/research-topics.json?revision=${encodeURIComponent(revision)}` : 'data/research-topics.json';
  return researchTopicArchive ??= fetch(url, {cache:revision ? 'force-cache' : 'no-cache', priority}).then(response => {
    if (!response.ok) throw new Error('Topic archive unavailable');
    return response.json();
  }).catch(error => {researchTopicArchive = undefined; throw error;});
}

const topicShardRequests = new Map();
function loadTopicShard(name, priority = 'auto') {
  const url = `data/research-topics/${encodeURIComponent(meta.source_revision)}/${name}.json?v=2`;
  if (!topicShardRequests.has(url)) {
    topicShardRequests.set(url, fetch(url, {cache:'force-cache', priority}).then(response => {
      if (!response.ok) throw new Error('Topic data unavailable');
      return response.json();
    }).catch(error => {
      topicShardRequests.delete(url);
      throw error;
    }));
  }
  return topicShardRequests.get(url);
}

async function loadTopicChartData(scope, details) {
  if (!meta.research_topic_shards) return loadResearchTopicArchive();
  if (meta.text_block && (scope.account || hasCountryArchive(scope))) {
    const [{rows}, catalog] = await Promise.all([
      topicIndex(scopeIndexKey(scope)), details ? topicIndex('catalog') : {},
    ]);
    const fields = [...meta.fields, unclassified];
    const papers = rows.filter(ref => ref[14]).map(ref => ({
      date:ref[2], products:ref[3], countries:ref[4], fields:ref[5].map(i => fields[i]),
      universities:ref[6].map(i => meta.universities[i]), topics:ref[14],
    }));
    return {papers, catalog};
  }
  const overview = await loadTopicShard('overview');
  const years = new Set(scope.months.map(month => month.slice(0,4)));
  const scoped = scope.account || scope.countries.length;
  const fieldFile = !scoped && overview.fields?.[scope.topic];
  let shards;
  if (!details) shards = [scoped ? await loadTopicShard('scoped-overview') : overview];
  else if (fieldFile) shards = [await loadTopicShard(fieldFile, 'low')];
  else shards = await Promise.all(overview.years.filter(year => years.has(year)).map(year => loadTopicShard(year)));
  return {
    catalog: Object.assign({}, ...shards.map(shard => shard.catalog)),
    papers: shards.flatMap(shard => shard.rows.map(([date,countries,universities,fields,products,count,topics]) =>
      ({date,countries,universities,fields,products,count,topics}))),
  };
}

function initResearchTopics(setResearchField, setTopicFilter, researchFieldColor) {
  const {fieldGroups, matchesProduct} = globalThis.PFinderFilters;
  const el = id => document.getElementById(id);
  const query = el('topics-query'), matches = el('topics-matches');
  const legend = el('topics-legend'), tip = el('topics-tip');
  const search = query.closest('.topic-search'), back = el('topics-back');
  const plot = el('topics-flow').parentElement;
  const integer = new Intl.NumberFormat('en-US');
  const decimal = new Intl.NumberFormat('en-US', {maximumFractionDigits: 2});
  const palette = ['#127c77','#466fae','#b07626','#8761ab','#598345','#ac5483','#558e9d',
    '#854c68','#9a7046','#64783e','#94637b','#bb783f','#606f9b','#77852d','#a54f60',
    '#776046','#647eaa','#745c93','#ad5b45','#b78934','#467e64','#9d6657','#486477',
    '#b65e78','#417f89','#8a8448'];
  const topCount = 5;
  let archive, scope, scopeKey, version = 0, model;
  let renderedScope, renderedDetailField, archiveKey;
  let selectedTopic = '', selectedPeriod = '';
  let detailField = '', overviewField = '', returnPeriod = '', overviewScroll = 0, zoomOrigin = '50% 50%', zoom;
  let tipAnchor, highlightedKey = '';
  const colors = new Map();
  const name = key => detailField ? archive.catalog[key].name : key;

  function intervalLabel(key) {
    return key.length === 4 ? key : new Intl.DateTimeFormat('en-US', {
      month:'short', year:'numeric', timeZone:'UTC',
    }).format(new Date(key + '-01T00:00:00Z'));
  }

  function groupPapers() {
    const months = new Set(scope.months);
    const yearly = months.size > 12;
    const interval = date => date.slice(0, yearly ? 4 : 7);
    const bins = new Map();
    for (const key of scope.months.map(interval)) {
      if (!bins.has(key)) bins.set(key, {key, total:0, series:new Map()});
    }
    const byKey = new Map();
    const field = scope.topic;
    let total = 0;
    for (const paper of archive.papers) {
      if (!months.has(paper.date.slice(0, 7)) ||
          !matchesProduct(paper.products, scope.product) ||
          (scope.account && !paper.universities.includes(scope.account)) ||
          (scope.countries.length && !paper.countries.some(code => scope.countries.includes(code)))) continue;
      const fields = fieldGroups(paper.fields);
      if (field && !fields.includes(field)) continue;
      const count = paper.count ?? 1;
      total += count;
      const bin = bins.get(interval(paper.date));
      bin.total += count;
      const keys = detailField ? paper.topics : (field ? [field] : new Set(fields));
      for (const key of keys) {
        byKey.set(key, (byKey.get(key) || 0) + count);
        if (!bin.series.has(key)) bin.series.set(key, {key, count:0});
        bin.series.get(key).count += count;
      }
    }
    return {total, bins:[...bins.values()], byKey};
  }

  function rankSeries() {
    model.eligible = [...model.byKey.keys()].sort((a,b) =>
      model.byKey.get(b) - model.byKey.get(a) || name(a).localeCompare(name(b)) || a.localeCompare(b));
    for (const bin of model.bins) {
      bin.ranked = [...bin.series.values()].sort((a,b) => b.count - a.count ||
        name(a.key).localeCompare(name(b.key)) || a.key.localeCompare(b.key));
      let rank = 0;
      bin.ranked.forEach((topic, index, ranked) => {
        if (topic.count !== ranked[index - 1]?.count) rank = index + 1;
        topic.rank = rank;
        topic.tied = topic.count === ranked[index - 1]?.count ||
          topic.count === ranked[index + 1]?.count;
        topic.share = 1000 * topic.count / bin.total;
      });
    }
  }

  function selectTopic(key, period = '', sync = true) {
    const changed = key !== selectedTopic || period !== selectedPeriod;
    selectedTopic = key;
    selectedPeriod = period;
    query.value = key ? name(key) : '';
    el('topics-clear').hidden = !key;
    el('topics-view-papers').hidden = !key;
    matches.hidden = true;
    render();
    if (sync) {
      if (key && changed) {
        d3.select('#topics-flow').selectAll('.topic-selected,.topic-period-selected')
          .classed('topic-selection-pulse', true);
        legend.querySelector('[aria-pressed="true"]')?.classList.add('topic-selection-pulse');
      }
      scope.detailTopic = key;
      scope.topicPeriod = period;
      scopeKey = JSON.stringify(scope);
      setTopicFilter(key, period);
    }
  }

  function searchTopics() {
    const words = query.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (selectedTopic && query.value !== name(selectedTopic)) {
      const typed = query.value;
      selectTopic('');
      query.value = typed;
    }
    el('topics-clear').hidden = !query.value;
    matches.replaceChildren();
    matches.hidden = !words.length || Boolean(selectedTopic) || !model;
    if (matches.hidden) return;
    const results = model.eligible.filter(key => words.every(word => name(key).toLocaleLowerCase().includes(word)));
    for (const key of results.slice(0, 10)) {
      const item = document.createElement('li'), button = document.createElement('button');
      button.type = 'button';
      button.textContent = name(key);
      button.onclick = () => {selectTopic(key); query.focus({preventScroll:true});};
      item.append(button);
      matches.append(item);
    }
    if (!results.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No matching topics in this selection.';
      matches.append(empty);
    }
  }

  function nodeDescription(point) {
    const {topic, bin} = point;
    const rank = (topic.tied ? 'Tied for rank ' : 'Rank ') + integer.format(topic.rank);
    return rank + ' · ' + integer.format(topic.count) + ' of ' + integer.format(bin.total) +
      ' papers · ' + decimal.format(topic.share) + ' per 1,000';
  }

  function assignColors(keys) {
    if (!detailField) {
      for (const key of keys) colors.set(key, researchFieldColor(key));
      return;
    }
    const used = new Set(), unassigned = [];
    for (const key of keys) {
      const color = colors.get(key);
      if (color && !used.has(color)) used.add(color);
      else unassigned.push(key);
    }
    const available = palette.filter(color => !used.has(color));
    unassigned.forEach((key,i) => {
      const color = available[i] || d3.hcl((i * 137.5) % 360, 48, 53).formatHex();
      colors.set(key, color);
    });
  }

  function highlight(key = '') {
    highlightedKey = key;
    const active = selectedTopic || key;
    d3.select('#topics-flow').selectAll('.topic-band,.topic-observation')
      .classed('topic-muted', d => Boolean(active) && d.key !== active && d.key !== key)
      .classed('topic-selected', d => Boolean(selectedTopic) && d.key === selectedTopic)
      .classed('topic-period-selected', d =>
        Boolean(selectedPeriod) && d.key === selectedTopic && d.bin?.key === selectedPeriod);
    for (const button of legend.querySelectorAll('button')) {
      button.classList.toggle('topic-highlight',button.dataset.topic === active);
    }
  }

  function clearTip() {
    if (tip.hidden && !highlightedKey) return;
    tip.hidden = true;
    tipAnchor = null;
    highlight('');
  }

  function positionTip(event) {
    if (tip.hidden) return;
    const box = event.currentTarget.getBoundingClientRect();
    const x = event.clientX ?? (box.left + box.width / 2);
    const y = event.clientY ?? box.bottom;
    const left = Math.max(6, Math.min(x + 12, document.documentElement.clientWidth - tip.offsetWidth - 6));
    const top = y + 12 + tip.offsetHeight <= window.innerHeight
      ? y + 12 : Math.max(6, y - tip.offsetHeight - 10);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function showTip(event, key, details) {
    tipAnchor = event.type === 'focus' ? event.currentTarget : null;
    highlight(key);
    tip.style.setProperty('--topic-color', colors.get(key));
    tip.querySelector('strong').textContent = name(key);
    tip.querySelector('span').textContent = details;
    tip.hidden = false;
    positionTip(event);
  }

  function cancelZoom() {
    if (zoom) {
      zoom.onfinish = null;
      zoom.cancel();
      zoom = null;
    }
  }

  function navigate(field, event, period = '') {
    cancelZoom();
    const previousField = detailField;
    if (field) {
      overviewField = scope.topic;
      returnPeriod = period;
      overviewScroll = plot.scrollLeft;
      zoomOrigin = '50% 50%';
      if (plot.contains(event.currentTarget)) {
        const bounds = plot.getBoundingClientRect(), target = event.currentTarget.getBoundingClientRect();
        const x = event.clientX ?? (target.left + target.width / 2);
        const y = event.clientY ?? (target.top + target.height / 2);
        const percent = value => Math.max(0, Math.min(100, 100 * value)) + '%';
        zoomOrigin = percent((x - bounds.left) / bounds.width) + ' ' + percent((y - bounds.top) / bounds.height);
      }
    }
    const swap = async () => {
      detailField = field;
      selectedTopic = selectedPeriod = '';
      scope.detailTopic = scope.topicPeriod = '';
      scopeKey = JSON.stringify(scope);
      setTopicFilter('', '');
      const nextFilter = field || overviewField;
      if (nextFilter === scope.topic) await update();
      else setResearchField(nextFilter);
      let focusTarget = back;
      if (!field) {
        plot.scrollLeft = overviewScroll;
        const point = d3.select('#topics-flow').selectAll('.topic-observation')
          .filter(p => p.key === previousField && p.bin.key === returnPeriod).node();
        focusTarget = (!plot.hidden && point) || [...legend.querySelectorAll('button')]
          .find(button => button.dataset.topic === previousField) || el('topics-toggle');
      }
      focusTarget.focus({preventScroll:true});
      const bounds = focusTarget.getBoundingClientRect();
      if (bounds.bottom > innerHeight || bounds.top < 0) {
        focusTarget.scrollIntoView({block:'nearest', inline:'nearest', behavior:'instant'});
      }
    };
    if (plot.hidden || !plot.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      swap();
      return;
    }
    clearTip();
    plot.style.transformOrigin = zoomOrigin;
    const normal = {transform:'scale(1)', opacity:1};
    const near = {transform:'scale(1.45)', opacity:0};
    const far = {transform:'scale(.78)', opacity:0};
    zoom = plot.animate([normal, field ? near : far], {duration:160, easing:'ease-in'});
    zoom.onfinish = async () => {
      if (el('topics-body').closest('[hidden]')) return;
      await swap();
      zoom = plot.animate([field ? far : near, normal], {duration:240, easing:'ease-out'});
    };
  }

  function drawLegend(keys) {
    legend.replaceChildren(...keys.map(key => {
      const item = document.createElement('li'), button = document.createElement('button');
      button.type = 'button';
      button.dataset.topic = key;
      button.style.setProperty('--topic-color',colors.get(key));
      button.textContent = name(key);
      if (detailField) button.setAttribute('aria-pressed',String(selectedTopic === key));
      button.onpointerenter = button.onfocus = () => highlight(key);
      button.onpointerleave = button.onblur = clearTip;
      button.onclick = event => {
        if (!detailField) return navigate(key, event);
        selectTopic(selectedTopic === key ? '' : key);
        query.focus({preventScroll:true});
      };
      item.append(button);
      return item;
    }));
  }

  function drawTimeline() {
    if (!plot.clientWidth) return;
    clearTip();
    const bins = model.bins;
    const visible = detailField
      ? new Set(bins.flatMap(bin => bin.ranked.slice(0, topCount).map(t => t.key)))
      : new Set(model.eligible);
    if (selectedTopic) visible.add(selectedTopic);
    assignColors(visible);
    const columns = bins.map(bin => bin.ranked.filter(t => visible.has(t.key)));
    const top = 54;
    const maxCount = Math.max(1,...columns.map(c => c.length));
    const height = Math.min(340, Math.max(64, maxCount * 32));
    const gap = Math.min(2, height / (2 * maxCount));
    const bottom = top + height;
    const peakPapers = d3.max(bins, bin => bin.total);
    const width = Math.max(plot.clientWidth, bins.length * 90);
    const svg = d3.select('#topics-flow').attr('viewBox', [0,0,width,bottom + 30].join(' '))
      .attr('width',width).attr('height',bottom + 30);
    svg.selectAll('*').remove();
    const x = index => bins.length === 1 ? width / 2 : 49 + index * (width - 98) / (bins.length - 1);
    const points = [], links = [];
    let previous = new Map();
    bins.forEach((bin, index) => {
      const column = svg.append('g').attr('class','topic-period').attr('data-period',bin.key);
      column.append('line').attr('x1',x(index)).attr('x2',x(index)).attr('y1',48).attr('y2',bottom + 8);
      column.append('text').attr('x',x(index)).attr('y',22).text(intervalLabel(bin.key));
      column.append('text').attr('class','topic-denominator').attr('x',x(index)).attr('y',39)
        .text(integer.format(bin.total) + (bin.total === 1 ? ' paper' : ' papers'));
      // Each paper counts once toward the column height, even with several tags or none.
      const fraction = bin.total / peakPapers;
      const columnHeight = height * fraction;
      const columnTop = top + (height - columnHeight) / 2;
      const entries = columns[index];
      if (!entries.length) {
        if (bin.total) {
          column.append('rect').attr('class','topic-untagged').attr('x',x(index) - 4).attr('width',8)
            .attr('y',columnTop).attr('height',columnHeight);
        }
        column.append('text').attr('class','topic-empty').attr('x',x(index)).attr('y',bin.total ? bottom + 20 : top + height / 2)
          .text(bin.total ? 'No topics' : 'No papers');
        previous = new Map();
        return;
      }
      const current = new Map();
      const spacing = gap * fraction;
      const ribbonHeight = columnHeight - (entries.length - 1) * spacing;
      const scale = ribbonHeight / d3.sum(entries, topic => topic.count);
      let cursor = columnTop;
      entries.forEach(topic => {
        const thickness = topic.count * scale;
        const point = {key:topic.key, topic, bin, x:x(index), y:cursor + thickness / 2, thickness, spacing};
        cursor += thickness + spacing;
        points.push(point);
        current.set(point.key, point);
        if (previous.has(point.key)) links.push({key:point.key, a:previous.get(point.key), b:point});
      });
      previous = current;
    });

    // The two publication cohorts have independently measured endpoint widths.
    const ribbon = d3.area().curve(d3.curveBumpX).x(p => p.x)
      .y0(p => p.y - p.thickness / 2).y1(p => p.y + p.thickness / 2);
    const centerline = d3.linkHorizontal().source(d => [d.a.x,d.a.y]).target(d => [d.b.x,d.b.y]);
    const bands = svg.append('g').selectAll('g').data(links).join('g').attr('class','topic-band');
    bands.append('path').attr('class','topic-ribbon').attr('d', d => ribbon([d.a,d.b])).attr('fill', d => colors.get(d.key));
    bands.append('path').attr('class','topic-hit-line').attr('d',centerline);
    function periodSummary(p) {
      return intervalLabel(p.bin.key) + ' · ' + nodeDescription(p);
    }
    bands.on('pointerenter', (event,d) => showTip(event, d.key, periodSummary(d.a) + '\n' + periodSummary(d.b)))
      .on('pointermove',positionTip).on('pointerleave', clearTip)
      .on('click', (event,d) => {
        if (detailField) selectTopic(selectedTopic === d.key ? '' : d.key);
        else navigate(d.key, event);
      });
    const nodes = svg.append('g').selectAll('g').data(points).join('g')
      .attr('class','topic-observation').attr('transform', p => 'translate(' + p.x + ',' + p.y + ')')
      .attr('tabindex',0).attr('role','button')
      .attr('aria-pressed', p => detailField ? String(p.key === selectedTopic && p.bin.key === selectedPeriod) : null)
      .attr('aria-label', p => name(p.key) + ' · ' + intervalLabel(p.bin.key) + ' · ' + nodeDescription(p));
    function inspect(event, p) {
      if (detailField) {
        const active = p.key === selectedTopic && p.bin.key === selectedPeriod;
        selectTopic(active ? '' : p.key, active ? '' : p.bin.key);
        d3.select('#topics-flow').selectAll('.topic-observation')
          .filter(point => point.key === p.key && point.bin.key === p.bin.key).node()?.focus({preventScroll:true});
      }
      else navigate(p.key, event, p.bin.key);
    }
    nodes.on('pointerenter focus', (event,p) => showTip(event, p.key, periodSummary(p)))
      .on('pointermove',positionTip).on('pointerleave blur', clearTip).on('click', inspect)
      .on('keydown', (event, p) => {
        if (event.key === 'Enter' || event.key === ' ') {event.preventDefault(); inspect(event, p);}
      });
    nodes.append('rect').attr('class','topic-hit-box').attr('x',-12).attr('y',p => -(p.thickness + p.spacing) / 2)
      .attr('width',24).attr('height',p => p.thickness + p.spacing);
    nodes.append('rect').attr('x',-4).attr('width',8).attr('y',p => -p.thickness/2)
      .attr('height',p => p.thickness).attr('fill',p => colors.get(p.key));
    drawLegend([...visible]);
    highlight();
  }

  function render() {
    const inField = Boolean(detailField);
    back.hidden = !inField;
    search.hidden = !inField || !model.eligible.length;
    el('topics-chart-title').textContent = inField ? detailField + ' · OpenAlex topics' : 'Research fields over time';
    el('topics-field-guide').hidden = inField;
    el('topics-detail-guide').hidden = !inField;
    legend.setAttribute('aria-label', inField ? 'OpenAlex topic color legend' : 'Research field color legend');
    el('topics-status').textContent = model.total ? '' : 'No papers match this selection.';
    el('topics-content').hidden = !model.total && !inField;
    plot.hidden = !model.total;
    if (!model.total) {
      legend.replaceChildren();
      return;
    }
    drawTimeline();
  }

  function rebuild() {
    model = groupPapers();
    rankSeries();
    const key = detailField && archive.catalog[scope.detailTopic] ? scope.detailTopic : '';
    selectTopic(key, key ? scope.topicPeriod : '', false);
    renderedScope = scope;
    renderedDetailField = detailField;
  }

  async function update() {
    const request = ++version;
    cancelZoom();
    clearTip();
    if (el('topics-body').hidden || !scope || (renderedScope === scope && renderedDetailField === detailField)) return;
    el('topics-retry').hidden = true;
    el('topics-content').hidden = true;
    try {
      const scoped = Boolean(scope.account || scope.countries.length);
      const key = meta.text_block && (scope.account || hasCountryArchive(scope))
        ? JSON.stringify([scopeIndexKey(scope),Boolean(detailField)])
        : detailField
        ? JSON.stringify([scoped, scope.topic, [...new Set(scope.months.map(month => month.slice(0,4)))].sort()])
        : (scoped ? 'scoped-overview' : 'overview');
      if (archiveKey !== key) {
        el('topics-status').textContent = 'Loading topic data…';
        const [data] = await Promise.all([loadTopicChartData(scope, Boolean(detailField)), loadChartLibrary()]);
        if (request !== version || el('topics-body').hidden) return;
        archive = data;
        archiveKey = key;
      }
      if (request !== version || el('topics-body').hidden) return;
      rebuild();
    } catch (error) {
      if (request !== version) return;
      el('topics-content').hidden = true;
      el('topics-status').textContent = 'Topic data could not be displayed.';
      el('topics-retry').hidden = false;
      console.error(error);
    }
  }
  const toggle = el('topics-toggle');
  if (meta.research_topic_shards) prefetchSection(toggle, () => loadTopicShard('overview', 'low'));
  toggle.addEventListener('click', update);
  back.addEventListener('click', event => navigate('', event));
  el('topics-retry').addEventListener('click', update);
  new ResizeObserver(([entry]) => {
    if (!entry.contentRect.width || !model || plot.hidden || el('topics-content').hidden) return;
    const width = Math.max(entry.target.clientWidth, model.bins.length * 90);
    if (Number(el('topics-flow').getAttribute('width')) !== width) drawTimeline();
  }).observe(plot);
  document.addEventListener('keydown', event => {if (event.key === 'Escape' && !tip.hidden) clearTip();});
  document.addEventListener('scroll', () => {
    if (tip.hidden) return;
    if (tipAnchor && tipAnchor === document.activeElement) {
      const rect = tipAnchor.getBoundingClientRect();
      if (rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth) {
        positionTip({currentTarget:tipAnchor});
        return;
      }
    }
    clearTip();
  }, true);
  query.addEventListener('input',searchTopics);
  query.addEventListener('focus',searchTopics);
  el('topics-clear').onclick = () => {selectTopic(''); query.focus();};
  search.addEventListener('focusout', event => {if (!search.contains(event.relatedTarget)) matches.hidden = true;});
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape') {query.focus(); matches.hidden = true; return;}
    if (matches.hidden) return;
    const buttons = [...matches.querySelectorAll('button')];
    if (!buttons.length) return;
    if (event.key === 'Enter' && event.target === query) {event.preventDefault(); buttons[0].click();}
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = buttons.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
      (next < 0 ? query : buttons[Math.min(next, buttons.length - 1)]).focus();
    }
  });
  return (selection, openField = false) => {
    const key = JSON.stringify(selection);
    if (key === scopeKey && (!openField || detailField === selection.topic)) return;
    scopeKey = key;
    if (openField && selection.topic && selection.topic !== detailField) {
      overviewField = scope?.topic === selection.topic ? '' : scope?.topic || '';
      returnPeriod = '';
      overviewScroll = plot.scrollLeft;
      detailField = selection.topic;
      selectedTopic = selectedPeriod = '';
    } else if (selection.topic !== scope?.topic && selection.topic !== detailField) {
      detailField = selection.detailTopic ? selection.topic : '';
      selectedTopic = '';
    }
    scope = selection;
    update();
  };
}
