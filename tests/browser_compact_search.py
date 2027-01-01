"""Compare static search with the source rows while blocking bulk downloads in Chromium."""
import json
import os
from urllib.parse import urljoin, urlsplit
from urllib.request import urlopen

from playwright.sync_api import sync_playwright


def test_compact_search():
    base = os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/')
    # Read the reference outside the browser so no search can reuse it.
    with urlopen(urljoin(base, 'data/papers.json')) as response:
        rows = json.load(response)['papers']
    ordered = sorted(rows, key=lambda r: (r['publication_date'], r['doi']), reverse=True)
    account = next(r['universities'][0] for r in ordered if r['universities'])
    day = ordered[0]['publication_date']
    cases = [
        ({}, 19, ordered),
        ({'product': 'MATLAB only', 'sort': 'date_asc'}, 2,
         [r for r in reversed(ordered) if 'MATLAB' in r['products'] and 'Simulink' not in r['products']]),
        ({'countries': ['KR'], 'first': True, 'sort': 'title'}, 1,
         sorted((r for r in rows if 'KR' in r['countries'] and 'KR' in r['first_author_countries']),
                key=lambda r: r['title'].lower().encode('utf-16-be'))),
        ({'account': account, 'sort': 'seen_desc'}, 1,
         sorted((r for r in rows if account in r['universities']),
                key=lambda r: (r.get('discovered_at') or '', r['doi']), reverse=True)),
        ({'from': day, 'query': '10.'}, 1,
         [r for r in ordered if r['publication_date'] == day and '10.' in r['doi']]),
    ]
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page()
        blocked = []

        def guard(route):
            name = urlsplit(route.request.url).path.split('/')[-1]
            if name.startswith('papers-') or name in (
                    'papers.json', 'research-topics.json', 'scoped-overview.json', 'researchers.json'):
                blocked.append(name)
                route.abort()
            else:
                route.continue_()

        page.route('**/*', guard)
        page.goto(base)
        page.locator('.paper').first.wait_for()
        for selection, number, expected in cases:
            result = page.evaluate("""async ([filters,n]) => {
              const page = await searchPapers({countries:[],sort:'date_desc',view:'all',...filters}, n);
              return [page.total,page.papers.map(p => p.doi)];
            }""", [selection, number])
            assert result == [len(expected), [r['doi'] for r in expected[(number-1)*6:number*6]]], selection
        page.evaluate("""async account => {
          const scope = {account,countries:[],months:[]};
          const chart = await loadTopicChartData(scope, true);
          if (!chart.papers.some(p => p.universities.includes(account))) throw Error('Missing account');
          const {rows} = await topicIndex('network');
          const dois = new Set(rows.slice(0,9).map(r => r[12].toLowerCase()));
          const f = {researcherGroup:{dois}, countries:[], sort:'date_desc', view:'all'};
          const page = await searchPapers(f,2);
          if (page.total !== 9 || page.papers.length !== 3) throw Error('Shared researcher group');
          const text = await (await exportPapers(f)).text();
          if (!page.papers.every(p => text.includes(p.doi))) throw Error('Missing CSV papers');
        }""", account)
        assert not blocked, blocked
        browser.close()


if __name__ == '__main__':
    test_compact_search()
