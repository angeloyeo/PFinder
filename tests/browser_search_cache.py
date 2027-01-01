"""Check pagination, refinement and cancellation against uncached search."""
import os

from playwright.sync_api import sync_playwright


def test_search_cache():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page()
        requested = []
        page.on('request', lambda request: requested.append(request.url))
        page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'))
        page.locator('.paper').first.wait_for()
        # A plain date range should use the small worldwide pages even without D1.
        page.evaluate("""async () => {
          const f = {countries:[], sort:'date_desc', view:'all'};
          const seen = new Set();
          for (let i = 1; i <= 4; ++i) {
            const {total, papers} = await searchPapers(f,i);
            if (total !== meta.total || papers.length !== Math.min(6, Math.max(0,total - (i-1)*6)))
              throw Error('Wrong worldwide page size');
            for (const paper of papers) {
              if (seen.has(paper.doi)) throw Error('Duplicate paper across pages');
              seen.add(paper.doi);
            }
          }
        }""")
        assert not any(url.endswith('/data/papers.json') for url in requested)
        page.evaluate("""async () => {
          const rows = Array.from({length: 60}, (_, i) => ({
            ...meta.first_page[i % 6], doi: 'sample-' + i,
            title: i % 2 ? 'Fixture alpha' : 'Fixture beta',
            countries: ['KR'], first_author_countries: i % 3 ? ['KR'] : [],
            corresponding_author_countries: i % 4 ? ['KR'] : [],
          }));
          const base = {countries:[], sort:'date_desc', view:'all'};
          let last;
          for (const options of [
            {query:'fixture'}, {query:'fixture'}, {query:'fixture a'},
            {query:'fixture alpha'}, {query:'fixture alpha',first:true},
            {query:'fixture alpha',first:true,corresponding:true},
            {query:'fixture alpha'}, {query:'fixture b'}, {query:'fixture',sort:'title'},
            {query:'fixture',sort:'date_asc'}, {query:''},
          ]) {
            const f = {...base,...options};
            const expected = matching(rows,f);
            const actual = await localMatches(rows,f,searchVersion);
            if (actual.length !== expected.length || actual.some((row,i) => row !== expected[i]))
              throw Error('Wrong ordered results for ' + JSON.stringify(options));
            if (last && last.query === 'fixture' && options.query === 'fixture' && !options.sort &&
                last.actual !== actual) throw Error('Repeated search rescanned rows');
            last = {...options,actual};
          }
          const stale = await localMatches(rows,base,searchVersion-1);
          if (stale.length) throw Error('Stale search returned results');
          const replacement = rows.slice(1);
          if ((await localMatches(replacement,base,searchVersion)).length !== replacement.length)
            throw Error('Archive switch reused old matches');
        }""")
        browser.close()


if __name__ == '__main__':
    test_search_cache()
