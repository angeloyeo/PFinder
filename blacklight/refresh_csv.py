"""Refresh the tracked CSV; errors leave the previous snapshot unchanged."""
import json
import os
from pathlib import Path
from .backfill_retry import merge_attempts
from .collector import collect
from .snapshot import ROOT, SnapshotStore, encode, read, write
from .review_controls import control

PROGRESS_KEYS = ('backfill_cursor', 'backfill_publication_start', 'verification_attempts', 'daily_backfill',
                 'pending_searches', 'pending_verification', 'pending_pmc_pages')


def refresh(directory=ROOT, collector=collect):
    rows, state = read(directory)
    progress_path = os.environ.get('COLLECT_PROGRESS_FILE')
    if progress_path and Path(progress_path).exists():
        progress = json.loads(Path(progress_path).read_text(encoding='utf-8'))
        manual_pending = {doi: paper for doi, paper in state.get('pending_verification', {}).items()
                          if (control(state.get('manual_review_controls'), doi) or {}).get('state') == 'pending'}
        merge_attempts(state.setdefault('verification_attempts', {}), progress.get('verification_attempts', {}))
        state.update({key: progress[key] for key in PROGRESS_KEYS if key in progress and key != 'verification_attempts'})
        if manual_pending:
            state.setdefault('pending_verification', {}).update(manual_pending)
    store = SnapshotStore(rows, state)
    report = collector(store)
    # Europe PMC enriches metadata; every published paper still requires public full-text evidence.
    optional_errors = {'Europe PMC metadata lookup partially failed'}
    report['warnings'] = report.get('warnings', []) + [error for error in report['errors'] if error in optional_errors]
    report['errors'] = [error for error in report['errors'] if error not in optional_errors]
    store.set_state('collection', report)
    print(json.dumps({'collection': report}, ensure_ascii=False), flush=True)
    if os.environ.get('GITHUB_STEP_SUMMARY') and 'pending_searches' in report:
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
            summary.write('\n### Daily paper collection\n\nMetric | Count\n--- | ---:\n')
            for label, key in [('New verified papers', 'new'), ('Awaiting first verification', 'awaiting_first_verification'),
                               ('Awaiting another full-text check', 'awaiting_reverification'),
                               ('Pending OpenAlex queries', 'pending_searches'), ('Pending Europe PMC cursors', 'pending_pmc_pages'),
                               ('Successful OpenAlex search pages', 'searches'), ('OpenAlex returned HTTP 429', 'openalex_rate_limited')]:
                summary.write(f"{label} | {report[key]}\n")
    if report['errors']:
        raise RuntimeError('Collection reported errors; the tracked snapshot was not changed.')
    if progress_path:
        progress = {key: store.state[key] for key in PROGRESS_KEYS if key in store.state}
        path = Path(progress_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_suffix('.tmp')
        staging.write_text(json.dumps(progress), encoding='utf-8')
        staging.replace(path)
    updated = store.load_papers()
    # Ignore timestamps when deciding whether substantive paper content changed.
    def content(items):
        return encode([{**row, 'checked_date': '', 'contact_checked_date': ''} for row in items])
    changed = content(updated) != content(rows)
    if changed:
        saved = {key: value for key, value in store.state.items()
                 if key not in ('pending_verification', 'pending_searches', 'pending_pmc_pages') or not progress_path}
        if progress_path:
            held = {doi: paper for doi, paper in store.state.get('pending_verification', {}).items()
                    if (control(store.state.get('manual_review_controls'), doi) or {}).get('state') == 'pending'}
            if held:
                saved['pending_verification'] = held
        write(directory, updated, saved)
    print(json.dumps({'csv_changed': changed, 'papers': len(updated)}), flush=True)
    return changed


if __name__ == '__main__':
    refresh()
