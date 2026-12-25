"""Build a local copy of the archive with 2027 papers and exercise Publication charts."""
import json
import os
import shutil
import sys
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from math import isclose
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from blacklight.snapshot import read, write
from tools import build_pages


@contextmanager
def rollover_site():
    root = build_pages.ROOT
    rows, state = read(root / 'data')
    rows = [row for row in rows if row['publication_date'] < '2027']
    for date, products, fields in [
        ('2026-12-31', ['Simulink'], ['Control Systems']),
        ('2027-01-01', ['MATLAB'], ['Control Systems']),
        ('2027-01-31', ['MATLAB', 'Simulink'], ['Control Systems', 'Signal Processing']),
        ('2027-03-01', ['Simulink'], []),
        ('2027-12-31', ['MATLAB'], ['Signal Processing']),
    ]:
        rows.append(dict(doi='https://doi.org/10.0000/rollover-'+date, title='Rollover fixture '+date,
                         publication_date=date, products=products, fields=fields, quotes='Test fixture.'))

    with TemporaryDirectory() as tmp:
        source = Path(tmp)
        for directory in ('static', 'templates'):
            shutil.copytree(root / directory, source / directory)
        for filename in ('rss/site-config.json', 'data/researcher-authorships.json',
                         'data/research-topic-annotations.jsonl'):
            target = source / filename
            target.parent.mkdir(exist_ok=True)
            shutil.copyfile(root / filename, target)
        # Of the two January MATLAB papers, one has two topics and one is untagged.
        annotations = source / 'data/research-topic-annotations.jsonl'
        with annotations.open('a', encoding='utf-8') as stream:
            record = ['https://doi.org/10.0000/rollover-2027-01-01', [['T10223', 'T10740'], True, {}]]
            stream.write(json.dumps(record) + '\n')
        write(source / 'data', rows, state)
        with patch.object(build_pages, 'ROOT', source):
            site = build_pages.build(source / 'site')
        handler = partial(SimpleHTTPRequestHandler, directory=str(site))
        with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                yield f'http://127.0.0.1:{server.server_port}/', rows
            finally:
                server.shutdown()
                thread.join()


def check_chart(page, url, rows):
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    period = page.locator('#dashboard-period')
    bars = page.locator('#dashboard-months button')
    info = page.locator('#dashboard-period-label')

    def open_on(instant):
        page.clock.set_fixed_time(instant)
        page.goto(url)
        expect(period).to_have_value('60')
        page.get_by_role('button', name='Publication charts', exact=True).click()

    def check_papers(expected):
        count = len(expected)
        expect(page.locator('#dashboard-paper-count')).to_have_text(f'{count:,}')
        expect(page.locator('#result-count')).to_have_text(f'{count:,} {"paper" if count == 1 else "papers"} in this view')
        links = page.locator('.paper-title a')
        first = sorted(expected, key=lambda r: (r['publication_date'], r['doi']), reverse=True)[:6]
        expect(links).to_have_count(len(first))
        assert links.evaluate_all('links => links.map(a => a.href)') == [row['doi'] for row in first]

    def bar(interval):
        return page.locator(f'#dashboard-months button[data-interval="{interval}"]')

    def check_labels_fit():
        extents = bars.locator('.dashboard-month-label').evaluate_all("""labels => labels.map(label => {
            const range = document.createRange();
            range.selectNodeContents(label);
            const {left, right, top, bottom} = range.getBoundingClientRect();
            return [left, right, top, bottom];
        })""")
        for index, (left, right, top, bottom) in enumerate(extents):
            assert 0 <= left < right <= page.viewport_size['width']
            assert all(right <= next_left or bottom <= next_top or next_bottom <= top
                       for next_left, _, next_top, next_bottom in extents[index+1:]), extents

    def check_column_heights(expected, monthly=False):
        flow = page.locator('#topics-flow')
        expect(flow).to_be_visible()
        counts = Counter(r['publication_date'][:7 if monthly else 4] for r in expected if 'MATLAB' in r['products'])
        periods = flow.locator('.topic-period')
        expect(periods.first).to_be_attached()
        heights = {}
        for column in periods.all():
            key = column.get_attribute('data-period')
            count = counts[key]
            expect(column.locator('.topic-denominator')).to_have_text(f'{count:,} {"paper" if count == 1 else "papers"}')
            label = datetime.strptime(key, '%Y-%m').strftime('%b %Y') if monthly else key
            markers = flow.locator(f'.topic-observation[aria-label*=" · {label} · "] rect:last-child')
            untagged = column.locator('.topic-untagged')
            if not count:
                expect(markers).to_have_count(0)
                expect(untagged).to_have_count(0)
                continue
            if untagged.count():
                expect(column.locator('.topic-empty')).to_have_text('No topics')
                expect(markers).to_have_count(0)
                markers = untagged
            heights[key] = markers.evaluate_all("""rects => {
                const boxes = rects.map(r => r.getBoundingClientRect());
                return Math.max(...boxes.map(b => b.bottom)) - Math.min(...boxes.map(b => b.top));
            }""")
        peak = max(counts, key=counts.get)
        assert heights[peak] > 0
        assert heights.keys() == counts.keys()
        for key, height in heights.items():
            expected_height = heights[peak] * counts[key] / counts[peak]
            assert isclose(height, expected_height, abs_tol=.001), (key, height, expected_height, counts)

    early = [r for r in rows if '2022-01-01' <= r['publication_date'] <= '2026-12-31']
    january = [r for r in rows if r['publication_date'].startswith('2027-01')]
    year = [r for r in rows if r['publication_date'].startswith('2027')]
    open_on(datetime(2026, 12, 31, 23, 59, 59, tzinfo=timezone.utc))
    expect(info).to_have_text('January 2022 – December 2026')
    expect(bar('2027')).to_have_count(0)
    check_papers(early)
    period.select_option('all')
    check_papers(rows)
    check_labels_fit()
    expect(bar('2027')).to_have_attribute('aria-label', '2027, 4 papers')
    bar('2027').click()
    check_papers(year)

    open_on(datetime(2027, 1, 1, tzinfo=timezone.utc))
    expect(info).to_have_text('February 2022 – January 2027')
    expect(bars).to_have_count(6)
    expect(bar('2027')).to_have_attribute('aria-label', '2027, 2 papers')
    check_labels_fit()
    recent = [r for r in rows if '2022-02-01' <= r['publication_date'] <= '2027-01-31']
    check_papers(recent)
    page.locator('#topics-toggle').click()
    check_column_heights(recent)
    # One of the two 2027 papers has both fields. It counts in both bands and once in the column.
    jan_ribbons = page.locator('.topic-observation[aria-label*=" · 2027 · "] rect:last-child')
    widths = jan_ribbons.evaluate_all('rects => rects.map(r => r.getBoundingClientRect().height)')
    assert len(widths) == 2 and isclose(widths[0], 2 * widths[1], abs_tol=.001)
    page.locator('#topics-legend').get_by_role('button', name='Control Systems', exact=True).click()
    expect(page.locator('#topics-chart-title')).to_have_text('Control Systems · OpenAlex topics')
    check_column_heights([row for row in recent if 'Control Systems' in row['fields']])
    points = page.locator('.topic-observation[aria-label*=" · 2027 · "]')
    expect(points).to_have_count(2)
    points.first.press('Enter')
    expect(page.locator('#papers .paper-title a')).to_have_text('Rollover fixture 2027-01-01')
    expect(page.get_by_role('button', name='Remove 2027 filter')).to_be_visible()
    topic = points.first.get_attribute('aria-label').split(' · ')[0]
    page.get_by_role('button', name=f'Remove {topic} filter').click()
    expect(page.locator('#topics-query')).to_have_value('')
    expect(page.locator('#dashboard-field')).to_have_value('Control Systems')
    page.locator('#topics-back').click()
    page.locator('#topics-legend').get_by_role('button', name='Signal Processing', exact=True).click()
    expect(page.locator('.topic-period[data-period="2027"] .topic-untagged')).to_have_count(1)
    check_column_heights([row for row in recent if 'Signal Processing' in row['fields']])
    page.locator('#topics-back').click()
    check_column_heights(recent)
    bar('2027').click()
    expect(info).to_have_text('January 2027')
    check_papers(january)
    expect(page.locator('#dashboard-fields li')).to_have_text(['Control Systems2', 'Signal Processing1'])
    page.get_by_role('button', name='Clear selection', exact=True).click()
    period.select_option('12')
    expect(bars).to_have_count(12)
    expect(bars.first).to_have_attribute('data-interval', '2026-02')
    expect(bars.last).to_have_attribute('data-interval', '2027-01')
    check_labels_fit()
    bars.last.click()
    check_papers(january)

    period.select_option('year-2027')
    expect(info).to_have_text('January 2027 – December 2027')
    expect(bars).to_have_count(12)
    check_labels_fit()
    check_papers(year)
    check_column_heights(year, monthly=True)
    page.locator('#topics-legend').get_by_role('button', name='Control Systems', exact=True).click()
    check_column_heights([row for row in year if 'Control Systems' in row['fields']], monthly=True)
    page.locator('#topics-back').click()
    expect(bar('2027-03')).to_have_attribute('aria-label', 'March 2027, 1 paper')
    expect(bar('2027-03').locator('.dashboard-column-bar')).to_be_visible()
    for product in ('MATLAB', 'Simulink'):
        page.locator('#dashboard-metrics').get_by_role('button', name=product, exact=True).click()
        check_papers([r for r in year if product in r['products']])
    page.locator('#dashboard-field').select_option('Control Systems')
    check_papers([r for r in january if 'Simulink' in r['products']])
    bar('2027-02').click()
    expect(info).to_have_text('February 2027')
    expect(bar('2027-02')).to_have_attribute('aria-label', 'February 2027, 0 papers')
    check_papers([])
    empty_bar = bar('2027-02').locator('.dashboard-column-bar')
    assert empty_bar.evaluate('el => el.getBoundingClientRect().height') == 0, 'Empty month draws a nonzero bar'
    open_on(datetime(2027, 12, 31, tzinfo=timezone.utc))
    expect(info).to_have_text('January 2023 – December 2027')
    expect(bars).to_have_count(5)
    bar('2027').click()
    check_papers(year)
    assert not errors, errors


def test_publication_rollover():
    with rollover_site() as (url, rows), sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'))
        for width in (1440, 390, 320):
            page = browser.new_page(viewport={'width': width, 'height': 900}, reduced_motion='reduce')
            check_chart(page, url, rows)
            page.close()
        browser.close()


if __name__ == '__main__':
    test_publication_rollover()
