"""Check network filters and field selection through the dropdown and the bubbles."""
import os
from datetime import datetime, timezone

from playwright.sync_api import expect, sync_playwright


def check_back_button_layout(page):
    back = page.get_by_role('button', name='Back to all groups', exact=True)
    expect(back).to_be_visible()
    # Keyboard focus can still be scrolling the page. Sample all positions in the same frame.
    box, title, frame = back.evaluate("""button => [button, document.querySelector('#researcher-chart-title'),
        document.querySelector('.researcher-chart-frame')].map(el => el.getBoundingClientRect().toJSON())""")
    assert abs(box['x'] - frame['x']) < 1
    assert box['x'] + box['width'] <= title['x']
    assert box['y'] <= title['y'] < frame['y']
    assert box['y'] + box['height'] <= frame['y']
    shown, hidden = page.locator('#researcher-group-navigation').evaluate("""nav => {
        const plot = document.querySelector('#researcher-network-plot');
        const measure = () => [plot.getBoundingClientRect().top + scrollY, document.documentElement.scrollHeight];
        const shown = measure();
        nav.hidden = true;
        const hidden = measure();
        nav.hidden = false;
        return [shown, hidden];
    }""")
    assert shown == hidden


def test_network_field():
    field = 'AI & Statistics'
    other = 'Control Systems'

    def paper(number, topic, names):
        authors = [[name, name, [['Example University', 'US']]] for name in names]
        return ['2025-01-01', f'https://doi.org/10.1234/{number}', f'Paper {number}',
                authors, [topic], ['MATLAB']]

    # C is a direct coauthor of B on papers in another field. D is two steps away.
    # E's repeated ID is one author. F's only coauthor has just one paper.
    papers = [paper(1, field, 'AB'), paper(2, other, 'BC'), paper(3, other, 'BC'),
              paper(4, other, 'CD'), paper(5, other, 'EE'), paper(6, other, 'E'),
              paper(7, other, 'FG'), paper(8, other, 'F')]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page(reduced_motion='reduce')
        page.clock.set_fixed_time(datetime(2025, 6, 1, tzinfo=timezone.utc))
        requests = []
        page.on('request', lambda request: requests.append(request.url))
        page.route('**/data/researchers.json', lambda route: route.fulfill(json={'papers': papers}))
        page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'))
        expect(page.locator('#dashboard-results')).to_be_visible()
        assert not any('/data/researchers.json' in url or '/vendor/d3' in url for url in requests)
        expect(page.locator('.researcher-network-node')).to_have_count(0)
        page.get_by_role('button', name='Researcher networks', exact=True).click()

        def network():
            expect(page.locator('#researcher-chart-title')).to_have_text(field)
            nodes = page.locator('.researcher-network-node')
            expect(nodes).to_have_count(2)
            result = {}
            for node in nodes.all():
                node.focus()
                result[node.get_attribute('data-researcher')] = (
                    node.get_attribute('aria-label'), page.locator('#researcher-network-tip').inner_text()
                )
            return result

        explore = page.get_by_role('button', name='Explore ' + field, exact=True)
        expect(explore).to_be_visible()

        def overview_layout():
            return page.locator('.researcher-field-label, '
                                '.researcher-network-group, .researcher-network-node').evaluate_all(
                'nodes => nodes.map(n => [n.dataset.researcher, n.textContent, n.style.left, '
                'n.style.top, n.style.width, n.style.height])')

        original = overview_layout()
        explore.click()
        from_bubble = network()
        expect(page.locator('#dashboard-field')).to_have_value(field)
        expect(page.get_by_role('button', name=f'Remove {field} filter', exact=True)).to_be_visible()
        check_back_button_layout(page)
        assert set(from_bubble) == {'A', 'B'}
        assert '1 coauthor shown' in from_bubble['B'][1]
        assert '1 paper in ' + field in from_bubble['B'][1]
        browse = page.locator('#dashboard-researchers-browse')
        browse.locator('summary').click()
        coauthor = page.locator('#dashboard-researchers-list li').filter(has=page.get_by_text('C', exact=True))
        expect(coauthor).to_have_count(0)
        page.locator('#researcher-chart-query').fill('C')
        expect(page.locator('#researcher-chart-results')).to_be_hidden()
        page.locator('#researcher-chart-query').fill('')
        browse.locator('summary').click()
        page.locator('.researcher-network-node[data-researcher="B"]').press('Enter')
        page.keyboard.press('Escape')
        expect(explore).to_be_focused()
        expect(page.locator('#dashboard-field')).to_have_value('')
        assert overview_layout() == original
        # Select a dot in the overview itself and follow it through the zoom.
        dot = page.locator('.researcher-network-node[data-researcher="A"]')
        dot.focus()
        paper_link = page.locator('.researcher-chart-stage').get_by_role('link', name='Paper 1', exact=True)
        expect(paper_link).to_have_count(1)
        expect(page.locator('#researcher-network-tip a')).to_have_attribute('href', 'https://doi.org/10.1234/1')
        for preference in ['no-preference', 'reduce']:
            page.emulate_media(reduced_motion=preference)
            dot.press('Enter')
            expect(page.locator('#researcher-chart-title')).to_have_text(field)
            expect(dot).to_have_attribute('aria-pressed', 'true')
            expect(page.locator('#researcher-network-tip strong')).to_have_text('A')
            expect(paper_link).to_have_count(1)
            expect(page.locator('#applied-filters')).to_contain_text('Researcher: A')
            if page.locator('#topics-body').is_hidden():
                page.locator('#topics-toggle').click()
            expect(page.locator('#topics-chart-title')).to_have_text(f'{field} · OpenAlex topics')
            dot.focus()
            page.keyboard.press('Escape')
            expect(explore).to_be_focused()
            assert overview_layout() == original
        page.locator('#dashboard-field').select_option(field)
        assert network() == from_bubble
        page.locator('#researcher-groups-back').click()
        expect(page.locator('#dashboard-researchers-status')).to_contain_text('2 researchers')
        page.get_by_role('button', name='Account', exact=True).click()
        expect(page.locator('.researcher-network-node')).to_have_count(2)
        page.locator('#dashboard-field').select_option('')
        minimum = page.get_by_role('spinbutton', name='Minimum papers per researcher')
        coauthors = page.get_by_role('checkbox', name='Has a coauthor in the filtered network')
        browse = page.locator('#dashboard-researchers-browse')
        status = page.locator('#dashboard-researchers-status')

        def check_members(expected):
            nodes = page.locator('.researcher-network-node')
            expect(nodes).to_have_count(len(expected))
            ids = nodes.evaluate_all('nodes => nodes.map(node => node.dataset.researcher)')
            assert set(ids) == set(expected)
            expect(status).to_contain_text(f'{len(expected)} researchers')
            expect(page.locator('#researcher-search-status')).to_have_text(f'{len(expected)} matching researchers')
            if len(expected) <= 6:
                assert set(browse.locator('li strong').all_text_contents()) == set(expected)

        check_members('ABCDEFG')
        coauthors.check()
        check_members('ABCDFG')
        minimum.fill('2')
        check_members('BC')
        coauthors.uncheck()
        check_members('BCEF')
        # The duplicate author entry on paper 5 does not count as a third paper.
        minimum.fill('3')
        check_members('BC')
        minimum.fill('2')
        coauthors.check()
        page.get_by_role('button', name='Research Field', exact=True).click()
        # A and B each have one AI paper. B's two Control Systems papers
        # count only when that field is selected.
        page.locator('#dashboard-field').select_option(field)
        expect(status).to_contain_text('No researchers match the network filters')
        page.locator('#dashboard-field').select_option(other)
        check_members('BC')
        researcher = page.locator('.researcher-network-node[data-researcher="B"]')
        pressed = page.locator('.researcher-network-node[aria-pressed="true"]')
        tip = page.locator('#researcher-network-tip')
        paper_filter = page.locator('#applied-filters').get_by_text('Researcher: B', exact=True)
        researcher.press('Enter')
        expect(paper_filter).to_be_visible()
        minimum.fill('1')
        expect(researcher).to_have_attribute('aria-pressed', 'true')
        expect(tip).to_contain_text('1 coauthor shown')
        minimum.fill('2')
        expect(researcher).to_have_attribute('aria-pressed', 'true')
        expect(tip.locator('strong')).to_have_text('B')
        expect(tip).to_contain_text('1 coauthor shown')
        expect(paper_filter).to_be_visible()
        expect(minimum).to_be_focused()
        minimum.fill('4')
        expect(status).to_contain_text('No researchers match the network filters')
        expect(page.locator('#researcher-network')).to_be_hidden()
        expect(page.locator('#researcher-groups-back')).to_be_visible()
        minimum.fill('1')
        check_members('BCDFG')
        expect(pressed).to_have_count(0)
        expect(paper_filter).to_have_count(0)
        page.locator('#dashboard-field').select_option('')
        page.get_by_role('button', name='Explore ' + field, exact=True).click()
        check_members('AB')
        minimum.fill('2')
        expect(status).to_contain_text('No researchers match the network filters')
        page.locator('#reset').click()
        check_members('ABCDEFG')
        expect(minimum).to_have_value('1')
        expect(coauthors).not_to_be_checked()

        query = page.get_by_role('searchbox', name='Find a researcher')
        zoom_out = page.locator('#researcher-coauthor-back')
        expect(page.get_by_role('combobox', name='Zoom into a coauthor group')).to_have_count(0)

        def find(name):
            query.fill(name)
            query.press('Enter')
            expect(pressed).to_have_attribute('data-researcher', name)
            expect(tip.locator('strong')).to_have_text(name)

        find('A')
        expect(page.locator('#researcher-chart-title')).to_contain_text(field)
        expect(zoom_out).to_be_visible()
        expect(page.locator('#applied-filters')).to_contain_text('Coauthor group: A and coauthors')
        query.press('Escape')
        expect(zoom_out).to_be_hidden()
        expect(page.locator('#researcher-chart-title')).to_contain_text(field)
        query.fill('C')
        expect(page.locator('#researcher-chart-results')).to_be_hidden()
        page.locator('#researcher-groups-back').click()
        find('C')
        expect(page.locator('#researcher-chart-title')).to_contain_text(other)
        find('E')
        expect(page.locator('#researcher-chart-title')).to_contain_text(other)
        expect(zoom_out).to_be_hidden()
        expect(tip).to_contain_text('No coauthors shown')
        expect(page.locator('#applied-filters')).to_contain_text('Researcher: E')
        for name in ['F', 'G', 'B']:
            find(name)
            expect(zoom_out).to_be_visible()
        expect(page.locator('#researcher-chart-marked li')).to_have_count(5)
        zoom_out.click()
        expect(query).to_be_focused()

        minimum.fill('2')
        find('F')
        expect(zoom_out).to_be_hidden()
        coauthors.check()
        query.fill('F')
        expect(page.locator('#researcher-chart-results')).to_be_hidden()
        browser.close()


def test_selected_researcher_papers():
    seed, collaborator = 'Local researcher', 'External collaborator'
    university = {seed: 'Yonsei University', collaborator: 'Partner University'}
    field, other = 'AI & Statistics', 'Control Systems'
    network, archive = [], []
    for title, date, names, topic in [
        ('Independent study', '2025-03-01', [collaborator], other),
        ('Joint study', '2025-02-01', [seed, collaborator], field),
        ('Local study', '2025-01-01', [seed], field),
        ('Older study', '2018-01-01', [collaborator], other),
    ]:
        doi = f'https://doi.org/10.1234/{len(network) + 1}'
        authors = [[name, name, [[university[name], 'KR']]] for name in names]
        network.append([date, doi, title, authors, [topic], ['MATLAB']])
        archive.append(dict(doi=doi, title=title, publication_date=date, authors=names,
                            universities=[university[name] for name in names], countries=['KR'],
                            fields=[topic], products=['MATLAB'], quotes='Data were processed using MATLAB.'))

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page(reduced_motion='reduce')
        page.clock.set_fixed_time(datetime(2025, 6, 1, tzinfo=timezone.utc))
        page.route('**/data/researchers.json', lambda route: route.fulfill(json={'papers': network}))
        page.route('**/data/papers.json', lambda route: route.fulfill(json={'papers': archive}))
        page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'))
        page.get_by_role('button', name='Researcher networks', exact=True).click()
        tip = page.locator('#researcher-network-tip')
        external = page.locator(f'[data-researcher="{collaborator}"]')
        titles = page.locator('.paper-title a')
        for grouping, group in [('Account', university[seed]), ('Research Field', field)]:
            selected_titles = ['Joint study'] if grouping == 'Research Field' else ['Independent study', 'Joint study']
            page.get_by_role('button', name=grouping, exact=True).click()
            page.get_by_role('button', name='Explore ' + group, exact=True).press('Enter')
            expect(titles).to_have_text(['Joint study', 'Local study'])
            external.press('Enter')
            expect(tip).to_contain_text('2 papers')
            expect(tip.locator('a')).to_have_text(selected_titles[0])
            expect(titles).to_have_text(selected_titles)
            if grouping == 'Research Field':
                expect(tip).to_contain_text('1 paper in ' + field)
            expect(titles.first).to_have_attribute('href', tip.locator('a').get_attribute('href'))
            page.locator('.paper-mention summary').first.click()
            expect(page.locator('.paper-mention blockquote').first).to_be_visible()
            page.locator('#query').fill('Joint')
            expect(titles).to_have_text(['Joint study'])
            page.locator('#query').fill('')
            expect(titles).to_have_text(selected_titles)
            external.press('Enter')
            expect(titles).to_have_text(['Joint study', 'Local study'])
            page.locator(f'[data-researcher="{seed}"]').press('Enter')
            tip.get_by_role('button', name='Zoom into coauthor group').click()
            expect(titles).to_have_text(['Joint study'])
            external.press('Enter')
            expect(titles).to_have_text(selected_titles)
            external.press('Enter')
            expect(titles).to_have_text(['Joint study'])
            page.locator('#researcher-coauthor-back').click()
            expect(titles).to_have_text(['Joint study', 'Local study'])
            page.locator('#researcher-groups-back').click()
        # An explicitly selected dashboard field continues to apply to the archive.
        page.locator('#dashboard-field').select_option(field)
        external.press('Enter')
        expect(page.locator('#applied-filters')).to_contain_text('Researcher: ' + collaborator)
        expect(titles).to_have_text(['Joint study'])
        browser.close()


def test_zoom_on_paged_network():
    field = 'AI & Statistics'
    names = [f'Author {i:03d}' for i in range(120)]
    papers = []
    for name in names:
        authors = ['Hub', name] if name < names[105] else [name]
        papers.append(['2025-01-01', f'https://doi.org/10.1234/{len(papers)}', name,
                       [[a, a, [['Example University', 'US']]] for a in authors], [field], ['MATLAB']])
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page(viewport={'width': 390, 'height': 844}, reduced_motion='reduce')
        page.clock.set_fixed_time(datetime(2025, 6, 1, tzinfo=timezone.utc))
        page.route('**/data/researchers.json', lambda route: route.fulfill(json={'papers': papers}))
        page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'))
        page.get_by_role('button', name='Researcher networks', exact=True).click()
        page.get_by_role('button', name='Explore ' + field, exact=True).click()
        plot = page.locator('#researcher-network-plot')
        nodes = plot.locator('.researcher-network-node')
        group = plot.locator('.researcher-network-group')
        hub = plot.locator('[data-researcher="Hub"]')
        status = page.locator('#researcher-group-page')
        tip = page.locator('#researcher-network-tip')
        back = page.locator('#researcher-coauthor-back')
        expect(status).to_contain_text('Page 1 of 2')
        expect(nodes).to_have_count(96)
        check_back_button_layout(page)
        hub.press('Enter')
        original = plot.evaluate_handle("p => [...p.querySelectorAll('[data-researcher]')]")
        first_page_ids = set(original.evaluate('ns => ns.map(n => n.dataset.researcher)'))
        layout = nodes.evaluate_all('ns => ns.map(n => [n.style.left,n.style.top,n.style.width])')

        def check_nodes():
            expect(nodes).to_have_count(96)
            assert original.evaluate('ns => ns.every(n => n.isConnected)')
            assert nodes.evaluate_all('ns => ns.map(n => [n.style.left,n.style.top,n.style.width])') == layout

        def transform():
            return group.evaluate("g => { const m = new DOMMatrix(getComputedStyle(g).transform); "
                                  "return [m.a, m.e, m.f]; }")

        tip.get_by_role('button', name='Zoom into coauthor group').click()
        expect(status).to_contain_text('Page 1 of 2')
        expect(back).to_be_focused()
        first_scale = transform()[0]
        assert first_scale > 1
        check_nodes()
        # Unrelated researchers remain on the canvas and can be reached by panning.
        assert plot.locator('.researcher-unrelated').count() > 0
        plot.evaluate("p => p.scrollIntoView({block:'center',behavior:'instant'})")
        box = plot.bounding_box()
        x, y = box['x']+12, box['y']+12
        before_pan = transform()
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x+25, y+30, steps=3)
        page.mouse.up()
        assert transform()[1:] != before_pan[1:]
        hub.dispatch_event('dblclick')
        assert transform()[0] > first_scale
        check_nodes()
        page.keyboard.press('Escape')
        expect(back).to_be_hidden()
        assert transform() == [1, 0, 0]
        check_nodes()

        hub.press('Enter')
        plot.evaluate("""p => {
            const a = p.querySelector('[aria-pressed="true"]').getBoundingClientRect();
            const b = p.querySelector('.researcher-related[aria-pressed="false"]').getBoundingClientRect();
            p.dispatchEvent(new MouseEvent('dblclick', {bubbles:true, cancelable:true,
                clientX:(a.left+a.right+b.left+b.right)/4, clientY:(a.top+a.bottom+b.top+b.bottom)/4}));
        }""")
        expect(back).to_be_visible()
        expect(tip.locator('strong')).to_have_text('Hub')
        assert transform()[0] > 1
        check_nodes()
        back.click()

        query = page.get_by_role('searchbox', name='Find a researcher')
        query.fill('Hub')
        query.press('Enter')
        expect(hub).to_have_attribute('aria-label', 'Hub, AI & Statistics, 105 papers, search highlight')
        expect(tip.locator('strong')).to_have_text('Hub')
        check_nodes()
        absent = next(name for name in names[:105] if not plot.locator(f'[data-researcher="{name}"]').count())
        query.fill(absent)
        query.press('Enter')
        expect(status).to_contain_text('Page 2 of 2')
        expect(plot.locator('[aria-pressed="true"]')).to_have_attribute('data-researcher', absent)
        expect(tip.locator('strong')).to_have_text(absent)
        page_two_ids = set(nodes.evaluate_all('ns => ns.map(n => n.dataset.researcher)'))
        assert not first_page_ids.intersection(page_two_ids)
        assert first_page_ids | page_two_ids == {'Hub', *names}
        page_two = plot.evaluate_handle("p => [...p.querySelectorAll('[data-researcher]')]")
        back.click()
        assert page_two.evaluate('ns => ns.every(n => n.isConnected)')
        expect(status).to_contain_text('Page 2 of 2')

        # Both highlights survive in the overview. Each appears only on its own group page.
        page.locator('#researcher-groups-back').click()
        expect(plot.locator('.researcher-network-node.researcher-search-mark')).to_have_count(2)
        page.get_by_role('button', name='Explore ' + field, exact=True).press('Enter')
        expect(status).to_contain_text('Page 1 of 2')
        expect(plot.locator('.researcher-network-node.researcher-search-mark')).to_have_attribute('data-researcher', 'Hub')
        expect(nodes).to_have_count(len(first_page_ids))
        assert set(nodes.evaluate_all('ns => ns.map(n => n.dataset.researcher)')) == first_page_ids
        page.locator('#researcher-group-next').click()
        expect(nodes).to_have_count(len(page_two_ids))
        assert set(nodes.evaluate_all('ns => ns.map(n => n.dataset.researcher)')) == page_two_ids
        query.fill('Hub')
        query.press('Enter')
        expect(status).to_contain_text('Page 1 of 2')
        expect(hub).to_have_attribute('aria-pressed', 'true')

        # A smaller viewport can separate a pinned researcher from the camera center.
        page.set_viewport_size({'width': 1280, 'height': 900})
        expect(nodes).to_have_count(len(names) + 1)
        pinned = plot.locator(f'[data-researcher="{absent}"]')
        pinned.press('Enter')
        expect(pinned).to_have_attribute('aria-pressed', 'true')
        page.set_viewport_size({'width': 390, 'height': 844})
        expect(status).to_contain_text('Page 2 of 2')
        expect(hub).to_have_count(0)
        expect(pinned).to_have_attribute('aria-pressed', 'true')
        expect(back).to_be_hidden()
        page.locator('#researcher-groups-back').click()
        pinned.press('Enter')
        expect(status).to_contain_text('Page 2 of 2')
        expect(pinned).to_have_attribute('aria-pressed', 'true')
        expect(hub).to_have_count(0)
        browser.close()


if __name__ == '__main__':
    test_network_field()
    test_selected_researcher_papers()
    test_zoom_on_paged_network()
