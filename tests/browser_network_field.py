"""Check that the field dropdown opens the same coauthor network as its bubble."""
import os

from playwright.sync_api import expect, sync_playwright


def test_network_field():
    field = 'AI & Statistics'
    other = 'Control Systems'

    def paper(number, topic, names):
        authors = [[name, name, [['Example University', 'US']]] for name in names]
        return ['2025-01-01', f'https://doi.org/10.1234/{number}', f'Paper {number}',
                authors, [topic], ['MATLAB']]

    # C is a direct coauthor of B on papers in another field. D is two steps away.
    papers = [paper(1, field, 'AB'), paper(2, other, 'BC'), paper(3, other, 'BC'),
              paper(4, other, 'CD')]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page(reduced_motion='reduce')
        page.route('**/data/researchers.json', lambda route: route.fulfill(json={'papers': papers}))
        page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'))
        page.get_by_role('button', name='Researcher networks', exact=True).click()

        def network():
            expect(page.locator('#researcher-chart-title')).to_have_text(field)
            nodes = page.locator('.researcher-network-node')
            expect(nodes).to_have_count(3)
            result = {}
            for node in nodes.all():
                node.focus()
                result[node.get_attribute('data-researcher')] = (
                    node.get_attribute('aria-label'), page.locator('#researcher-network-tip').inner_text()
                )
            return result

        page.get_by_role('button', name='Explore ' + field, exact=True).click()
        from_bubble = network()
        assert set(from_bubble) == {'A', 'B', 'C'}
        assert '2 coauthors shown' in from_bubble['B'][1]
        assert '1 coauthor shown' in from_bubble['C'][1]
        page.locator('#researcher-groups-back').click()
        page.locator('#dashboard-field').select_option(field)
        assert network() == from_bubble
        page.locator('#researcher-groups-back').click()
        expect(page.locator('#dashboard-researchers-status')).to_contain_text('3 researchers')
        page.get_by_role('button', name='Account', exact=True).click()
        expect(page.locator('.researcher-network-node')).to_have_count(3)
        page.locator('#dashboard-field').select_option('')
        expect(page.locator('.researcher-network-node')).to_have_count(4)
        browser.close()


if __name__ == '__main__':
    test_network_field()
