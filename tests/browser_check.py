"""Optional Playwright test against the built static site, including a URL subpath."""
import json
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

artifacts = Path('test-artifacts')
artifacts.mkdir(exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ['BROWSER_EXECUTABLE'], headless=True)
    page = browser.new_page(viewport={'width':1440, 'height':1050})
    errors=[]
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(os.environ.get('TEST_BASE_URL', 'http://127.0.0.1:8096/_site/'), wait_until='networkidle')
    page.locator('.paper').first.wait_for()
    assert page.locator('#hero-papers, #hero-search, .preview-paper, .intro article').count()==0
    assert page.locator('.search-status + #university-dashboard + #research').count()==1
    assert page.locator('#dashboard-rss').inner_html()==page.locator('#rss-updates').inner_html()
    assert page.locator('#papers .paper').count()==page.locator('.paper').count()
    assert page.locator('#total-stat, #updated, #search-time-note').count()==0
    assert page.locator('#archive-date-coverage').inner_text().startswith('Verified papers published:')
    assert page.locator('#last-refreshed').inner_text().startswith('Last refreshed:')
    assert page.locator('#last-refreshed').inner_text().endswith('KST')
    assert '?v=' in page.locator('script[src]').first.get_attribute('src')
    assert page.locator('html').get_attribute('lang')=='en'
    assert page.locator('.country-option').count()==14
    assert 'All countries in the list' in page.locator('#country-summary').inner_text()
    assert page.locator('#country-options small').count()==0
    assert 'not a complete list of papers' in page.locator('.source-note').inner_text()
    assert page.locator('#topic option').count()==17
    options=page.locator('#topic option').all_text_contents()[1:]
    assert options==sorted(options, key=str.casefold)
    assert page.locator('#from').get_attribute('placeholder')=='MM/DD/YYYY'
    assert page.locator('#to').get_attribute('placeholder')=='MM/DD/YYYY'
    page.locator('#from').fill('12/16/2024')
    page.locator('#from').dispatch_event('change')
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').from==='2024-12-16'")
    page.reload(wait_until='networkidle')
    assert page.locator('#from').input_value()=='12/16/2024'
    page.locator('#from').fill('02/30/2025')
    page.locator('#from').dispatch_event('change')
    page.wait_for_function("() => !document.getElementById('search-error').hidden")
    assert 'MM/DD/YYYY' in page.locator('#search-error').inner_text()
    page.locator('#reset').click()
    page.wait_for_function("() => !document.getElementById('rss-updates').disabled")
    assert page.locator('.header-help a').first.get_attribute('href')=='mailto:angeloyeo@gmail.com'
    assert page.locator('#alert-dialog').count()==0
    assert 'Email updates' not in page.locator('body').inner_text()
    dataset=page.evaluate('async () => await archive()')
    assert page.locator('#product option').all_text_contents()==['All products','MATLAB','Simulink']
    for product in ['MATLAB','Simulink']:
        page.locator('#product').select_option(product)
        expected_product=sum(product in row['products'] for row in dataset['papers'])
        page.wait_for_function("expected => document.getElementById('result-count').textContent.startsWith(Number(expected).toLocaleString()+' ')", arg=expected_product)
        page.wait_for_function("product => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').product===product", arg=product)
    page.reload(wait_until='networkidle')
    page.locator('.paper').first.wait_for()
    assert page.locator('#product').input_value()=='Simulink'
    with page.expect_download() as product_download:
        page.locator('#export').click()
    import csv
    with Path(product_download.value.path()).open(encoding='utf-8-sig', newline='') as stream:
        exported=list(csv.DictReader(stream))
    assert len(exported)==expected_product
    assert all('Simulink' in row['products'].split('; ') for row in exported)
    assert 'authors' in exported[0]
    assert 'corresponding_author_names' in exported[0]
    assert 'corresponding_author_emails' in exported[0]
    assert 'corresponding_contacts' not in exported[0]
    example=page.evaluate("""() => [...csvLines([{authors:['All Author','Second Author'],corresponding_names:['First Contact','No Email'],corresponding_authors:[{name:'First Contact',email:'first@example.org'}]}])].join('')""")
    import io
    example_row=next(csv.DictReader(io.StringIO(example.lstrip('\ufeff'))))
    assert example_row['authors']=='All Author; Second Author'
    assert example_row['corresponding_author_names']=='First Contact; No Email'
    assert example_row['corresponding_author_emails']=='first@example.org; '
    page.locator('#reset').click()
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').product===''")
    assert page.locator('#product').input_value()==''

    assert page.locator('[data-view=recent]').inner_text()=='Last 3 months'
    boundaries=page.evaluate('''() => {
      const sample={doi:'sample',countries:[],fields:[],universities:[],authors:[],first_author_countries:[],corresponding_author_countries:[]};
      const rows=['2026-09-15','2026-09-16','2026-12-16','2026-12-17'].map(publication_date=>({...sample,publication_date}));
      return matching(rows,{view:'recent'},new Date('2026-12-16T12:00:00Z')).map(row=>row.publication_date).sort();
    }''')
    assert boundaries==['2026-09-16','2026-12-16']
    assert page.evaluate("recentPublicationWindow(new Date('2026-05-31T12:00:00Z')).from")=='2026-02-28'
    page.locator('[data-view=recent]').click()
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').view==='recent'")
    assert page.locator('#view-description').inner_text().startswith('Published ')
    page.locator('[data-view=all]').click()
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').view==='all'")

    assert {c['code'] for c in dataset['metadata']['countries']}=={'US','CN','JP','KR','DE','FR','IT','ES','GB','SG','TH','AU','NZ','IN'}
    page.locator('#country-summary').click()
    page.locator('#country-options input[value=US]').check()
    page.locator('#country-summary').click()
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').countries?.includes('US')")
    expected=sum('US' in row['countries'] for row in dataset['papers'])
    assert page.locator('#result-count').inner_text().startswith(str(expected)+' ')
    mapping=dataset['metadata']['university_countries']
    expected_us=[name for name in dataset['metadata']['universities'] if 'US' in mapping.get(name, [])]
    assert page.locator('#account option').all_text_contents()==['All universities', *expected_us]
    school=next(name for name in expected_us if 'JP' not in mapping[name])
    page.locator('#account').select_option(school)
    page.locator('#country-summary').click()
    page.locator('#country-options input[value=JP]').check()
    expected_union=[name for name in dataset['metadata']['universities'] if {'US','JP'}.intersection(mapping.get(name, []))]
    assert page.locator('#account option').all_text_contents()==['All universities', *expected_union]
    assert page.locator('#account').input_value()==school
    page.locator('#country-options input[value=US]').uncheck()
    assert page.locator('#account').input_value()==''
    expected_jp=[name for name in dataset['metadata']['universities'] if 'JP' in mapping.get(name, [])]
    assert page.locator('#account option').all_text_contents()==['All universities', *expected_jp]
    page.locator('#country-options input[value=JP]').uncheck()
    assert page.locator('#account option').all_text_contents()==['All universities', *dataset['metadata']['universities']]
    page.locator('#country-summary').click()

    page.locator('#reset').click()
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').countries?.length===0")
    page.locator('#query').fill('UAV')
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').query==='UAV'")
    assert page.locator('#query').input_value()=='UAV'
    with page.expect_download() as download:
        page.locator('#export').click()
    path=download.value.path()
    assert 'UAV' in Path(path).read_text(encoding='utf-8-sig')
    page.reload(wait_until='networkidle')
    page.locator('.paper').first.wait_for()
    assert page.locator('#query').input_value()=='UAV'
    page.locator('#reset').click()
    page.wait_for_function("() => JSON.parse(sessionStorage.getItem('pfinder-filters') || '{}').query===''")
    assert page.evaluate('location.search')==''
    page.locator('nav a[href="#about"]').click()
    assert page.evaluate('location.hash')==''
    page.locator('#about').scroll_into_view_if_needed()
    page.wait_for_function("() => [...document.querySelectorAll('.guide-grid img')].every(img=>img.complete && img.naturalWidth>0)")
    page.screenshot(path=str(artifacts/'desktop.png'), full_page=True)
    for width in [768,390]:
        page.set_viewport_size({'width':width,'height':844})
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
    page.screenshot(path=str(artifacts/'mobile.png'), full_page=True)
    assert not errors, errors
    browser.close()
    print('Static subpath assets, fourteen countries, sixteen areas, hero search, CSV, clean URL, tab filter restore and mobile: PASS')
