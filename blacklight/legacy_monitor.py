"""Discover Korean-university MATLAB papers and retain evidence and weekly deltas.

Uses public OpenAlex, Europe PMC and publisher pages; no third-party packages.
Discovery is a bounded search, not exhaustive coverage of all publishers.
"""
import argparse, concurrent.futures, csv, datetime as dt, hashlib, html, json
import pathlib, re, shutil, time, urllib.error, urllib.parse, urllib.request
from html.parser import HTMLParser

ROOT=pathlib.Path(__file__).resolve().parent
CONFIG=json.loads((ROOT/'paper_monitor_config.json').read_text(encoding='utf-8'))
OUT=(ROOT/CONFIG.get('output_dir','paper_monitor')).resolve(); CACHE=OUT/'cache'

class Paragraphs(HTMLParser):
    def __init__(self):
        super().__init__(); self.stack=[]; self.active=None; self.blocks=[]; self.heading=None; self.references=False
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs); marker=' '.join(str(attrs.get(k,'')) for k in ['id','class'])
        skip=tag in ('script','style','nav','footer') or bool(re.search(r'(?:^|\s)(?:ref-list|references|bibliography|citation-list|reference-list)(?:\b|[-_])',marker,re.I))
        if re.search(r'(?:^|[\s_-])abstract(?:brief|id\d+|\d+)?(?:$|[\s_-])', marker, re.I):
            skip = True
        parent=self.stack[-1][1] if self.stack else False
        if tag not in ('meta','link','img','br','hr','input','source','wbr'): self.stack.append((tag,parent or skip))
        if tag in ('h2','h3'): self.heading=[]
        if (tag in ('p','li') or (tag == 'div' and 'html-p' in (attrs.get('class') or '').split())) and self.active is None: self.active=(tag,[])
    def handle_endtag(self,tag):
        if tag in ('h2','h3') and self.heading is not None:
            heading=''.join(self.heading).strip()
            if re.fullmatch(r'(?:\d+\.?\s*)?(?:References|Bibliography)',heading,re.I): self.references=True
            self.heading=None
        if self.active and tag==self.active[0]:
            value=re.sub(r'\s+',' ',''.join(self.active[1])).strip()
            if value and not self.references: self.blocks.append(value)
            self.active=None
        for i in range(len(self.stack)-1,-1,-1):
            if self.stack[i][0]==tag: del self.stack[i:]; break
    def handle_data(self,data):
        if self.heading is not None: self.heading.append(data)
        if self.active and not self.references and not (self.stack and self.stack[-1][1]): self.active[1].append(data)

def request(url,cache=True):
    path=CACHE/(hashlib.sha256(url.encode()).hexdigest()+'.json')
    if cache and path.exists(): return json.loads(path.read_text(encoding='utf-8'))
    error=None
    for attempt in range(2):
        try:
            req=urllib.request.Request(url,headers={'User-Agent':'BlackLightPaperMonitor/1.0 (academic literature discovery)','Accept':'application/json,text/html,application/xml'})
            with urllib.request.urlopen(req,timeout=22) as response:
                body=response.read(8_000_000).decode('utf-8','replace')
                result={'url':response.url,'body':body,'checked_at':dt.datetime.now(dt.timezone.utc).isoformat()}
            if cache:
                path.write_text(json.dumps(result,ensure_ascii=False),encoding='utf-8')
            return result
        except (OSError,urllib.error.URLError) as exc:
            error=str(exc)
            if getattr(exc, 'code', None) == 429:
                retry = (getattr(exc, 'headers', None) or {}).get('Retry-After', '')
                if attempt == 0 and retry.isdigit() and 1 <= int(retry) <= 5:
                    time.sleep(int(retry))
                    continue
                break
            time.sleep(0.5*(attempt+1))
    return {'url':url,'error':error,'body':''}

def search(job,start,end):
    field,query=job
    params={'filter':f'authorships.countries:kr,from_publication_date:{start},to_publication_date:{end},type:article',
            'search':query,'sort':'publication_date:desc','per-page':CONFIG['page_size']}
    url='https://api.openalex.org/works?'+urllib.parse.urlencode(params)
    result=request(url,cache=False)
    if result.get('error'): return field,query,[],result['error'],url,0
    try:
        data=json.loads(result['body']); return field,query,data.get('results',[]),'',url,data.get('meta',{}).get('count',0)
    except ValueError as exc: return field,query,[],str(exc),url,0

def universities(p):
    return sorted({i['display_name'] for a in p.get('authorships',[]) for i in a.get('institutions',[]) if i.get('country_code')=='KR' and i.get('type')=='education'})

def abstract(p):
    index=p.get('abstract_inverted_index') or {}; positions={i:w for w,ids in index.items() for i in ids}
    return ' '.join(positions[i] for i in sorted(positions))

from .taxonomy import classify_text


def classify(p):
    return classify_text(p.get('title', '') + ' ' + abstract(p))


def epmc_lookup(papers):
    found={}; errors=[]
    for start in range(0,len(papers),35):
        chunk=papers[start:start+35]
        query=' OR '.join('DOI:"'+p['doi'].split('doi.org/')[-1]+'"' for p in chunk)
        url='https://www.ebi.ac.uk/europepmc/webservices/rest/search?'+urllib.parse.urlencode({'query':query,'format':'json','resultType':'core','pageSize':100})
        result=request(url)
        if result.get('error'): errors.append(result['error']); continue
        try:
            for x in json.loads(result['body']).get('resultList',{}).get('result',[]):
                if x.get('doi'): found[x['doi'].lower()]=x
        except ValueError as exc: errors.append(str(exc))
    return found,errors

def fulltext_urls(p,meta):
    urls=[]
    pmc=meta.get('pmcid','')
    if pmc: urls.append('https://pmc.ncbi.nlm.nih.gov/articles/'+pmc+'/')
    for location in p.get('locations',[]):
        url=location.get('landing_page_url') or ''
        if 'pmc.ncbi.nlm.nih.gov' in url or 'ncbi.nlm.nih.gov/pmc/' in url: urls.append(url)
    doi=p.get('doi',''); suffix=doi.split('doi.org/')[-1]
    if suffix.startswith('10.1038/'):
        urls.append('https://www.nature.com/articles/'+suffix.split('/')[-1])
    if suffix.startswith('10.3389/'):
        journal={'fneur':'neurology','fmed':'medicine','fpubh':'public-health','fpsyg':'psychology','fnins':'neuroscience','fnbot':'neurorobotics','fphys':'physiology','fnhum':'human-neuroscience','frspt':'signal-processing'}.get(suffix.split('/')[1].split('.')[0])
        if journal: urls.append('https://www.frontiersin.org/journals/'+journal+'/articles/'+suffix+'/full')
    for location in p.get('locations',[]):
        url=location.get('landing_page_url') or ''
        if url.startswith('http') and not url.startswith('https://doi.org/') and not url.endswith('.pdf'): urls.append(url)
    urls.append(doi)
    return list(dict.fromkeys(urls))[:4]

def verify(p,meta):
    failures=[]; checked=[]; evidence=[]; found_body=False
    for url in fulltext_urls(p,meta):
        result=request(url); raw=result.get('body','')
        if result.get('error'): failures.append(url+': '+result['error']); continue
        if re.search(r'Checking your browser|Just a moment|Access Denied|Enable JavaScript and cookies',raw[:6000],re.I):
            failures.append(url+': access challenge'); continue
        parser=Paragraphs()
        try: parser.feed(raw)
        except Exception as exc: failures.append(str(exc)); continue
        blocks=parser.blocks
        if sum(map(len,blocks))<2500: failures.append(url+': insufficient text'); continue
        checked.append(result['url']); found_body=True
        for block in blocks:
            if not re.search(r'\bMATLAB\b',block,re.I): continue
            if len(block)<75 or re.search(r'^\s*\d+[.)]?\s*.*\b(?:doi|ISBN)\b',block,re.I): continue
            m=re.search(r'\bMATLAB\b',block,re.I)
            snippet=block[max(0,m.start()-220):min(len(block),m.end()+450)]
            usage=bool(re.search(r'used|using|implemented|performed|developed|processed|computed|calculat|simulat|analy[sz]|MathWorks|R20\d\d|toolbox|software',block,re.I))
            if usage: evidence.append({'url':result['url'],'quote':snippet})
        if evidence: break
    university_affs=sorted({s for a in p.get('authorships',[]) for s in a.get('raw_affiliation_strings',[])})
    epmc_affs=sorted({af.get('affiliation','') for a in meta.get('authorList',{}).get('author',[]) for af in a.get('authorAffiliationDetailsList',{}).get('authorAffiliation',[]) if af.get('affiliation')})
    status='confirmed_usage_context' if evidence else 'not_found_in_accessible_text' if found_body else 'fulltext_unavailable'
    title=p.get('title',''); fields=classify(p)
    if not fields: fields=list(p.get('_search_fields',[]))
    data_urls=[l.get('url') for l in meta.get('fullTextUrlList',{}).get('fullTextUrl',[]) if l.get('documentStyle')=='html']
    result={
        'doi':p['doi'],'title':title,'publication_date':p.get('publication_date',''),'journal':p.get('primary_location',{}).get('source',{}).get('display_name','') if p.get('primary_location',{}).get('source') else '',
        'fields':'; '.join(fields),'korean_universities':'; '.join(universities(p)),
        'korean_authors':'; '.join(a.get('author',{}).get('display_name','') for a in p.get('authorships',[]) if any(i.get('country_code')=='KR' and i.get('type')=='education' for i in a.get('institutions',[]))),
        'korean_first_author':str(any(a.get('author_position')=='first' and any(i.get('country_code')=='KR' and i.get('type')=='education' for i in a.get('institutions',[])) for a in p.get('authorships',[]))),
        'korean_corresponding_authors':'; '.join(a.get('author',{}).get('display_name','') for a in p.get('authorships',[]) if a.get('is_corresponding') and any(i.get('country_code')=='KR' and i.get('type')=='education' for i in a.get('institutions',[]))),
        'affiliations':' | '.join(epmc_affs or university_affs),'affiliation_source':'Europe PMC + OpenAlex' if epmc_affs else 'OpenAlex author affiliation metadata',
        'openalex_evidence_url':p.get('id','').replace('https://openalex.org/','https://api.openalex.org/works/'),
        'matlab_status':status,'matlab_quotes':' | '.join(e['quote'] for e in evidence),
        'fulltext_evidence_urls':'; '.join(dict.fromkeys(e['url'] for e in evidence)),
        'checked_urls':'; '.join(checked),'pmcid':meta.get('pmcid',''),
        'open_access':str(p.get('open_access',{}).get('is_oa',False)),
        'data_availability':'not_reviewed','search_fields':'; '.join(sorted(p.get('_search_fields',[]))),
        'errors':' | '.join(failures),'checked_date':dt.date.today().isoformat()}
    print(status,p.get('publication_date'),title[:90],flush=True)
    return result

def write_csv(path,rows):
    fields=['doi','title','publication_date','journal','fields','korean_universities','korean_authors','korean_first_author','korean_corresponding_authors','affiliations','affiliation_source','openalex_evidence_url','matlab_status','matlab_quotes','fulltext_evidence_urls','checked_urls','pmcid','open_access','data_availability','search_fields','errors','checked_date','first_seen','last_seen']
    with path.open('w',encoding='utf-8-sig',newline='') as f:
        w=csv.DictWriter(f,fieldnames=fields,extrasaction='ignore'); w.writeheader(); w.writerows(rows)

def export_reports():
    destination=CONFIG.get('report_export_dir')
    if not destination: return None
    target=pathlib.Path(destination)
    if target.resolve()==OUT.resolve(): raise ValueError('Export destination must differ from internal output directory.')
    files=[]
    for name in ['confirmed_papers.csv','latest_new_papers.csv','latest_report_ko.md','initial_shortlist_ko.md','engage_shortlist.csv','README_ko.md']:
        source=OUT/name
        if source.is_file(): files.append(source)
    for name in ['verified_candidates.csv','new_confirmed.csv','report_ko.md','summary.json','search_log.json']:
        files.extend(sorted((OUT/'runs').glob('*/'+name)))
    target.mkdir(parents=True,exist_ok=True)
    for source in files:
        output=target/source.relative_to(OUT)
        output.parent.mkdir(parents=True,exist_ok=True)
        staging=output.with_name(output.name+'.blacklight.tmp')
        shutil.copy2(source,staging)
        staging.replace(output)
    print(json.dumps({'report_export_dir':str(target),'exported_files':len(files)},ensure_ascii=False),flush=True)
    return target

def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--initial',action='store_true'); parser.add_argument('--date'); parser.add_argument('--verify-per-field',type=int); parser.add_argument('--export-only',action='store_true'); args=parser.parse_args()
    OUT.mkdir(exist_ok=True); CACHE.mkdir(exist_ok=True)
    if args.export_only:
        export_reports(); return
    today=dt.date.fromisoformat(args.date) if args.date else dt.datetime.now(dt.timezone(dt.timedelta(hours=9))).date()
    state_path=OUT/'state.json'; state=json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else {'papers':{},'last_success_date':None}
    # Retain a generous overlap to catch indexing delays; refresh the full window monthly.
    baseline=not state.get('last_success_date') or args.initial
    full_refresh=baseline or today.day<=7
    start=today-dt.timedelta(days=CONFIG['lookback_days'] if full_refresh else CONFIG['overlap_days'])
    run_id=dt.datetime.now().strftime('%Y%m%d_%H%M%S'); run=OUT/'runs'/run_id; run.mkdir(parents=True)
    discovered={}; logs=[]; errors=[]
    jobs=[(field,q) for field,queries in CONFIG['fields'].items() for q in queries]
    with concurrent.futures.ThreadPoolExecutor(5) as pool:
        futures=[pool.submit(search,job,start.isoformat(),today.isoformat()) for job in jobs]
        for future in concurrent.futures.as_completed(futures):
            field,query,papers,error,url,total=future.result(); logs.append({'field':field,'query':query,'hits':total,'returned':len(papers),'error':error,'url':url})
            if error: errors.append(query+': '+error)
            for p in papers:
                if not p.get('doi') or not universities(p): continue
                key=p['doi'].lower()
                if key not in discovered: discovered[key]=p; discovered[key]['_search_fields']=[]
                if field not in discovered[key]['_search_fields']: discovered[key]['_search_fields'].append(field)
    selected={}; limit=args.verify_per_field or CONFIG['verify_per_field']
    for field in CONFIG['fields']:
        candidates=[p for p in discovered.values() if field in classify(p)]
        candidates.sort(key=lambda p:p.get('publication_date',''),reverse=True)
        # Prefer new candidates; retry unresolved records as publisher indexing develops.
        candidates.sort(key=lambda p:state['papers'].get(p['doi'].lower(),{}).get('matlab_status')=='confirmed_usage_context')
        for p in candidates[:limit]: selected[p['doi'].lower()]=p
    papers=list(selected.values())
    (run/'discovered_openalex.json').write_text(json.dumps(list(discovered.values()),ensure_ascii=False,indent=2),encoding='utf-8')
    (run/'search_log.json').write_text(json.dumps(logs,ensure_ascii=False,indent=2),encoding='utf-8')
    print('DISCOVERED',len(discovered),'SELECTED',len(papers),flush=True)
    metadata,epmc_errors=epmc_lookup(papers); errors.extend(epmc_errors)
    verified=[]
    with concurrent.futures.ThreadPoolExecutor(CONFIG['workers']) as pool:
        futures=[pool.submit(verify,p,metadata.get(p['doi'].split('doi.org/')[-1].lower(),{})) for p in papers]
        for future in concurrent.futures.as_completed(futures): verified.append(future.result())
    new=[]
    for r in verified:
        key=r['doi'].lower(); previous=state['papers'].get(key,{})
        r['first_seen']=previous.get('first_seen',today.isoformat()); r['last_seen']=today.isoformat()
        if r['matlab_status']=='confirmed_usage_context' and previous.get('matlab_status')!='confirmed_usage_context': new.append(r)
        if previous.get('matlab_status')=='confirmed_usage_context' and r['matlab_status']!='confirmed_usage_context':
            previous['last_seen']=today.isoformat(); state['papers'][key]=previous
        else: state['papers'][key]=r
    all_confirmed=sorted([r for r in state['papers'].values() if r['matlab_status']=='confirmed_usage_context'],key=lambda r:r['publication_date'],reverse=True)
    current=sorted([r for r in verified if r['matlab_status']=='confirmed_usage_context'],key=lambda r:r['publication_date'],reverse=True)
    write_csv(run/'verified_candidates.csv',verified); write_csv(run/'new_confirmed.csv',new)
    write_csv(OUT/'confirmed_papers.csv',all_confirmed); write_csv(OUT/'latest_new_papers.csv',new)
    if any(not l['error'] for l in logs): state['last_success_date']=today.isoformat()
    state_path.write_text(json.dumps(state,ensure_ascii=False,indent=2),encoding='utf-8')
    summary={'date':today.isoformat(),'window_start':start.isoformat(),'baseline':baseline,'searches':len(logs),'discovered_korean_university_candidates':len(discovered),'verified':len(verified),'confirmed_this_run':len(current),'new_confirmed':len(new),'total_confirmed':len(all_confirmed),'errors':errors,'run_path':str(run)}
    (run/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2),encoding='utf-8')
    lines=['# 국내 대학 MATLAB 논문 모니터링', '',f"조사일 {today}; 검색 기간 {start}–{today}. 국내 대학 후보 {len(discovered)}편 중 {len(verified)}편의 공개 본문을 확인했고, 사용 맥락을 찾은 논문은 {len(current)}편입니다. 신규 확인 {len(new)}편, 누적 확인 {len(all_confirmed)}편.",'',
           '국내 대학 저자의 참여를 기준으로 합니다. 한국 교신저자·한국 주도 연구·국내 대학이 투고한 사실을 확정하는 기준은 아닙니다. Defense는 레이더·소나 등 기술 분야 관련성이며 군사 목적을 확정하지 않습니다. 분야는 제목·초록 기반 자동 분류이고 중복될 수 있습니다.', '',
           '공개 본문의 MATLAB 사용 맥락을 인용합니다. 기관과 분야, 인용문은 개별 연락 전에 원문에서 검토해야 합니다. 검색은 API의 최신 결과 일부를 확인하는 방식으로, 모든 출판사·유료 본문을 포함한 전수조사가 아닙니다. BlackLight의 난수 패턴·데이터 진위 조사는 수행하지 않습니다.', '',
           '|날짜|분야|논문|국내 대학|MATLAB 근거|','|---|---|---|---|---|']
    for r in current:
        quote=r['matlab_quotes'][:650].replace('|','/')
        lines.append(f"|{r['publication_date']}|{r['fields']}|[{r['title']}]({r['doi']})|{r['korean_universities']}|[{quote}]({r['fulltext_evidence_urls'].split('; ')[0]})|")
    lines+=['','검색 오류: '+(' | '.join(errors) if errors else '없음'),'', '누적 목록: [confirmed_papers.csv](confirmed_papers.csv). 이번 신규 목록: [latest_new_papers.csv](latest_new_papers.csv). 실행별 후보·검색 로그는 runs 폴더에 보존합니다.']
    (OUT/'latest_report_ko.md').write_text('\n'.join(lines)+'\n',encoding='utf-8')
    (run/'report_ko.md').write_text('\n'.join(lines)+'\n',encoding='utf-8')
    print(json.dumps(summary,ensure_ascii=False),flush=True)
    export_reports()
    if not any(not l['error'] for l in logs): raise SystemExit(2)

if __name__=='__main__': main()
