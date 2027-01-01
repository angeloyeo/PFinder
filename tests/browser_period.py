"""Check the default publication period against the built archive."""
import json
import os
from datetime import datetime, timezone
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright


def test_period():
    base = os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/').rstrip('/') + '/'
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page()
        # Playwright's base64 transport exceeds the Node string limit on the full archive.
        with urlopen(urljoin(base, 'data/papers.json')) as response:
            papers = json.load(response)['papers']
        recent = sorted(papers, key=lambda paper: (paper['publication_date'], paper['doi']), reverse=True)
        loaded = []
        page.on('request', lambda request: loaded.append(urlsplit(request.url).path))
        period = page.locator('#dashboard-period')

        def check_view(expected):
            count = len(expected)
            expect(page.locator('#dashboard-paper-count')).to_have_text(f'{count:,}')
            expect(page.locator('#result-count')).to_have_text(f'{count:,} {"paper" if count == 1 else "papers"} in this view')
            assert page.locator('.paper-title a').evaluate_all('links => links.map(a => a.getAttribute("href"))') == [
                paper['doi'] for paper in expected[:6]]

        # December makes the default span five complete calendar years.
        page.clock.set_fixed_time(datetime(2026, 12, 15, tzinfo=timezone.utc))
        page.goto(base)
        expect(period).to_be_enabled()
        assert period.locator('option').all_text_contents()[:2] == ['All time', 'Last 5 years']
        expect(period).to_have_value('60')
        expect(page.locator('#dashboard-period-label')).to_have_text('January 2022 – December 2026')
        selected = [p for p in recent if '2022-01-01' <= p['publication_date'] <= '2026-12-31']
        check_view(selected)
        if selected[:6] == [p for p in recent[:6] if '2022-01-01' <= p['publication_date'] <= '2026-12-31']:
            assert not any(path.endswith('/data/papers.json') for path in loaded)
        authorships = page.request.get(urljoin(base, 'data/researchers.json')).json()['papers']
        researchers = {author_id for published, _, _, authors, *_ in authorships
                       if '2022-01-01' <= published <= '2026-12-31'
                       for author_id, _, affiliations in authors if affiliations}
        toggle = page.get_by_role('button', name='Researcher networks', exact=True)
        if researchers and toggle.count():
            toggle.click()
            expect(page.locator('#dashboard-researchers-status')).to_contain_text(
                f'{len(researchers):,} researchers · January 2022 – December 2026')
            toggle.click()
        period.select_option(label='All time')
        check_view(recent)
        page.locator('#reset').click()
        expect(period).to_have_value('60')
        check_view(selected)

        # Leap February checks both the rolling start month and the inclusive end day.
        page.clock.set_fixed_time(datetime(2024, 2, 10, tzinfo=timezone.utc))
        page.reload()
        expect(page.locator('#dashboard-period-label')).to_have_text('March 2019 – February 2024')
        check_view([p for p in recent if '2019-03-01' <= p['publication_date'] <= '2024-02-29'])
        url = base + '?' + urlencode({'filters': json.dumps({'from':'', 'to':''})})
        page.goto(url)
        expect(period).to_have_value('all')
        check_view(recent)
        browser.close()


if __name__ == '__main__':
    test_period()
