/* Shared by the search page and RSS Worker. */
(function () {
const unclassified = 'Unclassified';
function fieldGroups(fields) {
  return fields.length ? fields : [unclassified];
}
function recentPublicationWindow(today=new Date()) {
  const end=today.toISOString().slice(0,10);
  const month=new Date(Date.UTC(today.getUTCFullYear(),today.getUTCMonth()-3,1));
  const lastDay=new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth()+1,0)).getUTCDate();
  month.setUTCDate(Math.min(today.getUTCDate(),lastDay));
  return {from:month.toISOString().slice(0,10),to:end};
}
function publicationWindow(f, today=new Date()) {
  let from=f.from || '', to=f.to || '';
  if(f.view==='recent') {
    const recent=recentPublicationWindow(today);
    from=[from,recent.from].sort().pop();
    to=to && to<recent.to?to:recent.to;
  }
  if(f.rolling_days) {
    const cutoff=new Date(today); cutoff.setUTCDate(cutoff.getUTCDate()-Number(f.rolling_days));
    from=[from,cutoff.toISOString().slice(0,10)].sort().pop();
  }
  return {from,to};
}
function semanticConstraints(filters, countries) {
  const query = filters.query.normalize('NFKC');
  const namedCountries = countries.filter(({code,name})=>{
    if (filters.ignoredCountries?.includes(code)) return false;
    if (code === 'KR' && /\b(?:Republic of Korea|Korean)\b|대한민국|한국/i.test(query)) return true;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    return new RegExp(`\\b${escaped}\\b`,'i').test(query);
  }).map(({code})=>code);
  const products = ['MATLAB','Simulink'].filter(product=>!filters.ignoreProduct && new RegExp(`\\b${product}\\b`,'i').test(query));
  const product = products.length === 1 ? products[0] : '';
  const conflicts = [];
  if (namedCountries.length && filters.countries.length &&
      !namedCountries.some(code=>filters.countries.includes(code))) conflicts.push('Country');
  const selectedProducts = filters.product === 'Both MATLAB and Simulink'
    ? ['MATLAB','Simulink'] : [filters.product?.replace(/ only$/, '')];
  if (product && filters.product && !selectedProducts.includes(product)) conflicts.push('Product');
  return {...filters,
    countries:filters.countries.length
      ? filters.countries.filter(code=>!namedCountries.length || namedCountries.includes(code))
      : namedCountries,
    product:filters.product || product,
    conflicts,
  };
}
function paperPredicate(f, today=new Date()) {
  const selected=new Set(f.countries || []);
  const releases=new Set(f.matlab_releases || []);
  const tokens=(f.query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const {from,to}=publicationWindow(f,today);
  const containsToken = value => String(value ?? '').toLowerCase().includes(tokens[0]);
  return row=>{
    if(releases.size && !row.matlab_releases?.some(release=>releases.has(release))) return false;
    if(selected.size && !row.countries.some(code=>selected.has(code))) return false;
    if(f.topic && !fieldGroups(row.fields).includes(f.topic)) return false;
    if(!matchesProduct(row.products, f.product)) return false;
    if(f.account && !row.universities.includes(f.account)) return false;
    if((from && row.publication_date<from) || (to && row.publication_date>to)) return false;
    const discovered=(f.discovered_from || f.discovered_to) && (row.discovered_at || '').slice(0,10);
    if((f.discovered_from && discovered<f.discovered_from) || (f.discovered_to && (!discovered || discovered>f.discovered_to))) return false;
    const roleCountries=selected.size ? selected : (f.first || f.corresponding) && new Set(row.countries);
    if(f.first && !row.first_author_countries.some(code=>roleCountries.has(code))) return false;
    if(f.corresponding && !row.corresponding_author_countries.some(code=>roleCountries.has(code))) return false;
    if (!tokens.length) return true;
    // A single token cannot cross the spaces between fields. Stop at the first hit.
    if (tokens.length === 1) {
      return containsToken(row.title) || containsToken(row.quotes) || containsToken(row.affiliations) ||
        containsToken(row.doi) || containsToken(row.journal) || row.authors.some(containsToken) ||
        row.universities.some(containsToken) || row.fields.some(containsToken);
    }
    const text=[row.title,row.journal,row.doi,row.quotes,row.affiliations,...row.authors,...row.universities,...row.fields].join(' ').toLowerCase();
    return tokens.every(token=>text.includes(token));
  };
}
function matching(rows, f, today=new Date()) {
  return sortPapers(rows.filter(paperPredicate(f,today)),f);
}
function sortPapers(result,f) {
  const compare=(a,b)=>a<b?-1:a>b?1:0;
  return result.sort((a,b)=>{
    if(f.sort==='title') return compare(a.title.toLowerCase(),b.title.toLowerCase());
    const key=f.sort==='seen_desc'?'discovered_at':'publication_date';
    const order=compare(a[key] || '',b[key] || '') || compare(a.doi,b.doi);
    return f.sort==='date_asc'?order:-order;
  });
}

function* csvLines(rows, includeHeader = true) {
  const columns=['doi','title','publication_date','journal','countries','universities','authors','fields','products','corresponding_author_names','corresponding_author_emails','quotes','evidence_urls','checked_date','matlab_releases'];
  const cell=value=>{
    let text=Array.isArray(value)?value.join('; '):String(value || '');
    if(/^[\s]*[=+@-]/.test(text)) text="'"+text;
    return '"'+text.replace(/"/g,'""')+'"';
  };
  if(includeHeader) yield '\ufeff'+columns.map(cell).join(',')+'\r\n';
  for(const row of rows) {
    const contacts=row.corresponding_authors || [];
    const names=[...new Set([...(row.corresponding_names || []),...contacts.map(contact=>contact.name)].filter(Boolean))];
    const pairs=names.flatMap(name=>{
      const emails=[...new Set(contacts.filter(contact=>contact.name===name).map(contact=>contact.email || ''))];
      return (emails.length?emails:['']).map(email=>({name,email}));
    });
    const values={...row,corresponding_author_names:pairs.map(pair=>pair.name),corresponding_author_emails:pairs.map(pair=>pair.email)};
    yield columns.map(key=>cell(values[key])).join(',')+'\r\n';
  }

}

 function matchesProduct(products = [], product) {
   if (!product) return true;
   const matlab = products.includes('MATLAB');
   const simulink = products.includes('Simulink');
   if (product === 'Both MATLAB and Simulink') return matlab && simulink;
   if (product === 'MATLAB only') return matlab && !simulink;
   if (product === 'Simulink only') return simulink && !matlab;
   return products.includes(product);
 }
 globalThis.PFinderFilters = {matching, paperPredicate, sortPapers, matchesProduct, fieldGroups, unclassified, recentPublicationWindow, publicationWindow, semanticConstraints, csvLines};
})();
