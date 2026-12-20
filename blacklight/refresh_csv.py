"""Refresh the tracked CSV; errors leave the previous snapshot unchanged."""
import json
import os
from pathlib import Path
from .collector import collect
from .snapshot import ROOT, SnapshotStore, encode, read, write

PROGRESS_KEYS = ('backfill_cursor', 'backfill_publication_start', 'verification_attempts', 'daily_backfill')


def refresh(directory=ROOT, collector=collect):
    rows, state = read(directory)
    progress_path = os.environ.get('COLLECT_PROGRESS_FILE')
    if progress_path and Path(progress_path).exists():
        progress = json.loads(Path(progress_path).read_text(encoding='utf-8'))
        state.update({key: progress[key] for key in PROGRESS_KEYS if key in progress})
    store = SnapshotStore(rows, state)
    report = collector(store)
    # Europe PMC enriches metadata; every published paper still requires public full-text evidence.
    optional_errors = {'Europe PMC metadata lookup partially failed'}
    report['warnings'] = report.get('warnings', []) + [error for error in report['errors'] if error in optional_errors]
    report['errors'] = [error for error in report['errors'] if error not in optional_errors]
    store.set_state('collection', report)
    print(json.dumps({'collection': report}, ensure_ascii=False), flush=True)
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
        write(directory, updated, store.state)
    print(json.dumps({'csv_changed': changed, 'papers': len(updated)}), flush=True)
    return changed


if __name__ == '__main__':
    refresh()
