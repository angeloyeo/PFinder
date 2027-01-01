"""Check mobile researcher selection against the real built network and its DOI list."""
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def test_network_papers():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page(viewport={'width': 390, 'height': 844}, has_touch=True)
        requests = []
        errors = []
        page.on('request', lambda request: requests.append(urlsplit(request.url).path))
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.route('**/data/papers.json', lambda route: route.abort())
        page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'))
        page.get_by_role('button', name='Researcher networks', exact=True).click()
        nodes = page.locator('.researcher-network-node')
        expect(nodes.first).to_be_visible(timeout=15000)
        # Pick a real overview researcher who has a second page of papers in their field.
        identity, name, field, expected = page.evaluate("""async () => {
          const url = 'data/researcher-networks/' + meta.researcher_networks.revision + '/all-overview.json';
          const summary = await (await fetch(url)).json();
          for (const [id,name,,,,,,field] of summary.researchers) {
            if (!document.querySelector('[data-researcher="'+CSS.escape(id)+'"]')) continue;
            const [group,,locations] = summary.groups[field];
            const index = locations[id]?.[96];
            if (index === undefined) continue;
            const path = url.replace('all-overview.json','all/'+group+'/96/'+index+'.json');
            const groupPage = await (await fetch(path)).json();
            const dois = groupPage.papers.filter(([ids]) => ids.includes(id)).map(([,doi]) => doi);
            if (dois.length > 6) return [id,name,field,dois];
          }
          throw Error('No multi-page researcher in the overview');
        }""")
        node = page.locator(f'.researcher-network-node[data-researcher="{identity}"]')
        page.locator('#topics-toggle').click()
        node.tap()
        expect(page.locator('#researcher-chart-title')).to_have_text(field, timeout=15000)
        expect(page.locator('#applied-filters')).to_contain_text('Researcher: ' + name)
        expect(page.locator('#result-count')).to_have_text(f'{len(expected):,} papers in this view')
        links = page.locator('.paper-title a')
        for start in (0, 6):
            if start:
                page.locator('#next').click()
            expect(links.first).to_have_attribute('href', expected[start])
            assert links.evaluate_all('links => links.map(a => a.getAttribute("href"))') == expected[start:start+6]
        assert not any(path.endswith('/data/papers.json') for path in requests)
        assert any('/papers/' in path and '/researcher-networks/' in path for path in requests)
        expect(page.locator('#topics-chart-title')).to_contain_text(field)
        assert any('/field-' in path and '/research-topics/' in path for path in requests)
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    test_network_papers()
