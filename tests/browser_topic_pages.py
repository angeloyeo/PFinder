"""Check a mobile field, topic and chart period without loading the complete archives."""
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def test_topic_pages():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        page = browser.new_page(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
        errors, requests = [], []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('request', lambda request: requests.append(urlsplit(request.url).path))
        for file in ('papers.json', 'research-topics.json'):
            page.route(f'**/data/{file}*', lambda route: route.abort())
        page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'))
        page.locator('#topics-toggle').tap()
        page.locator('#topics-legend').get_by_role('button', name='Control Systems', exact=True).tap()
        topic = page.locator('#topics-legend button[aria-pressed][data-topic^="T"]').first
        expect(topic).to_be_visible(timeout=15000)
        expect(page.locator('#applied-filters')).to_contain_text('Control Systems')
        label = topic.inner_text()
        topic.tap()
        expect(page.locator('#applied-filters')).to_contain_text(label, timeout=15000)
        links = page.locator('.paper-title a')
        expect(links).to_have_count(6)
        first = links.first.get_attribute('href')
        page.locator('#next').tap()
        expect(links.first).not_to_have_attribute('href', first)
        page.locator('#previous').tap()
        expect(links.first).to_have_attribute('href', first)
        point = page.locator('.topic-observation[aria-pressed]').first
        name, period, *_ = point.get_attribute('aria-label').split(' · ')
        point.press('Enter')
        expect(page.locator('#applied-filters')).to_contain_text(name)
        expect(page.locator('#applied-filters')).to_contain_text(period)
        expect(links.first).to_be_visible()
        assert any('/papers/T' in path for path in requests)
        assert not any(path.endswith(('/data/papers.json', '/data/research-topics.json')) for path in requests)
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    test_topic_pages()
