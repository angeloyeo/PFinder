"""Refresh data on GitHub Actions and decide whether Pages needs publishing."""
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from blacklight.refresh_csv import refresh
from blacklight.snapshot import read
from tools.refresh_openalex_topics import refresh as refresh_topics
from tools.build_pages import staff_review_url


def git(*args):
    result = subprocess.run(['git', *args], cwd=ROOT, capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError('Git ' + args[0] + ' failed. Check workflow write permission and concurrent changes.')
    return result.stdout.strip()


def main():
    os.chdir(ROOT)
    review_url = staff_review_url()
    changed = False
    softcite = os.environ.get('REFRESH_SOFTCITE') == 'true'
    if softcite or os.environ.get('REFRESH_DATA') == 'true':
        if softcite:
            from tools.refresh_softcite import refresh as refresh_softcite
            changed = refresh_softcite()
        else:
            changed = refresh()
        head = git('rev-parse', 'HEAD')
        remote = git('ls-remote', 'origin', 'refs/heads/main').split()[0]
        if remote != head:
            raise RuntimeError('main changed during collection. Run a new workflow; no force push is performed.')
        if not softcite or changed:
            changed = refresh_topics() or changed
        if changed:
            git('config', 'user.name', 'github-actions[bot]')
            git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com')
            git('add', '--', ':(glob)data/papers*.csv*', 'data/collection.json', 'data/research-topic-annotations.jsonl')
            git('commit', '-m', 'Refresh verified paper snapshot [skip ci]')
            git('push', 'origin', 'HEAD:main')
            print('Refreshed data committed and pushed: ' + git('rev-parse', 'HEAD'))
        else:
            print('No changes to papers or topic annotations.')
    _, state = read()
    revision = git('rev-parse', 'HEAD')
    needs_deploy = True
    try:
        request = urllib.request.Request(os.environ['PAGES_URL'].rstrip('/') + '/data/papers.json',
                                         headers={'Cache-Control': 'no-cache'})
        with urllib.request.urlopen(request, timeout=20) as response:
            published = json.load(response)['metadata']
        needs_deploy = (published.get('dataset_sha256') != state['dataset_sha256']
                        or published.get('source_revision') != revision or published.get('review_url', '') != review_url)
    except (OSError, ValueError, KeyError):
        pass
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        output.write('needs_deploy=' + str(needs_deploy).lower() + '\n')
        output.write('revision=' + revision + '\n')
    print(json.dumps({'papers_changed': changed, 'needs_deploy': needs_deploy, 'papers': len(read()[0])}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('ERROR: ' + str(error), file=sys.stderr)
        sys.exit(1)
