"""Export one consistent snapshot of the latest pinned academic notices over verified TLS."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[3]
DATA = ROOT / 'apps/api/data/genaius'
CLOUD = ROOT / 'apps/api/data/gcp'
SOURCE = DATA / 'source.json'
REFERENCE = ROOT / 'docs/verification/2026-11-21-pinned-postgres/verification.json'

SQL = """
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT json_build_object('database', current_database(), 'readOnly', current_setting('transaction_read_only'),
    'tls', (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),
    'readAt', transaction_timestamp(), 'serverVersion', current_setting('server_version'));
WITH selected AS MATERIALIZED (
  SELECT DISTINCT native_key, canonical_url, title, build_id, review_state, production_enabled
  FROM notice_staging.pinned_documents
)
SELECT json_build_object('articleId', d.native_key, 'title', d.title, 'url', d.canonical_url,
    'buildId', b.id, 'revisionId', r.id, 'contentHash', r.content_hash, 'inputHash', b.input_hash,
    'batchId', o.batch_id, 'buildBatchId', b.batch_id, 'fetchedAt', o.observed_at,
    'capturedAt', r.captured_at, 'publishedAt', r.metadata->>'publishedDate',
    'reviewState', d.review_state, 'productionEnabled', d.production_enabled, 'document', b.document,
    'originals', (SELECT json_object_agg(p.id, a.sha256) FROM notice_staging.parts p
        JOIN notice_staging.build_assets a ON (a.build_id,a.alias)=(p.build_id,p.original_asset_alias)
        WHERE p.build_id=b.id))
FROM selected d JOIN notice_staging.builds b ON b.id=d.build_id
JOIN notice_staging.revisions r ON r.id=b.revision_id
JOIN LATERAL (
    SELECT batch_id,observed_at FROM notice_staging.observations
    WHERE item_id=r.item_id AND revision_id=r.id AND (metadata->'selectionReasons')::jsonb ? 'pinned'
    ORDER BY observed_at DESC, batch_id DESC LIMIT 1
) o ON true ORDER BY d.native_key::bigint DESC;
COMMIT;
"""


def fingerprint(value):
    encoded = json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':')).encode()
    return hashlib.sha256(encoded).hexdigest()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False, encoding='utf-8') as file:
        json.dump(value, file, ensure_ascii=True, separators=(',', ':'), allow_nan=False)
        file.write('\n')
        temp = Path(file.name)
    temp.replace(path)


def verify(rows, reference):
    if not rows or len({r['articleId'] for r in rows}) != len(rows):
        raise ValueError('No pinned notices or duplicate source notices')
    if len({r['batchId'] for r in rows}) != 1:
        raise ValueError('Snapshot contains multiple observation batches')
    matched = reference is not None and rows[0]['batchId'] == reference['batch']
    if matched and set(reference['observedPinnedIdsInOrder']) != {r['articleId'] for r in rows}:
        raise ValueError('Pinned membership differs from the verified collection')
    for row in rows:
        row['documentSha256'] = fingerprint(row['document'])
        if matched:
            prior = reference['sourcePackageFingerprints'].get(row['buildId'], {})
            if (prior.get('article'), prior.get('document')) != (row['articleId'], row['documentSha256']):
                raise ValueError('Cloud build or document fingerprint differs for ' + row['articleId'])
        parts = row['document']['parts']
        if {p['id'] for p in parts} != set(row['originals']):
            raise ValueError('Missing original file hash for ' + row['articleId'])
        if matched:
            original = next(n for n in reference['docsInBoardOrder'] if n['articleId'] == row['articleId'])
            expected = {a['filename']: a['sha256'] for a in original['attachments']}
            for p in parts:
                digest = original['rawHtmlSha256'] if p['role'] == 'body' else expected.get(p['filename'])
                if digest != row['originals'][p['id']]:
                    raise ValueError('Original file hash differs for ' + row['articleId'] + '/' + p['id'])
    return matched


def export(output, reference_path):
    uri = (f'host=kit-pg-dev hostaddr=127.0.0.1 port=15432 dbname=kit_professor_ai_dev '
           f'user=kit_dev sslmode=verify-full sslrootcert={CLOUD}/server.crt connect_timeout=10')
    env = dict(os.environ, PGPASSFILE=str(CLOUD / 'database.pgpass'), PGCLIENTENCODING='UTF8',
               PGOPTIONS='-c default_transaction_read_only=on -c timezone=UTC -c statement_timeout=90000')
    result = subprocess.run(['psql', '-XwqAt', '-v', 'ON_ERROR_STOP=1', uri],
                            input=SQL, capture_output=True, text=True, env=env, check=True, timeout=150)
    connection, *rows = [json.loads(line) for line in result.stdout.split('\n') if line]
    if connection['database'] != 'kit_professor_ai_dev' or not connection['tls'] or connection['readOnly'] != 'on':
        raise ValueError('Unexpected database, TLS or transaction mode')
    reference = json.loads(reference_path.read_text()) if reference_path and reference_path.is_file() else None
    matched = verify(rows, reference)
    revisions = [{key: row[key] for key in ('articleId', 'buildId', 'revisionId', 'inputHash',
                                             'contentHash', 'documentSha256', 'originals')} for row in rows]
    meta = {**connection, 'provider': 'Google Cloud Compute Engine PostgreSQL',
            'schema': 'notice_staging', 'view': 'pinned_documents', 'batchId': rows[0]['batchId'],
            'collectedAt': max(r['fetchedAt'] for r in rows), 'sourceRevision': fingerprint(revisions),
            'noticeCount': len(rows), 'partCount': sum(len(row['originals']) for row in rows),
            'matchedVerifiedPackage': matched, 'revisions': revisions}
    write_json(output, {'metadata': meta, 'notices': rows})
    print(json.dumps({k: v for k, v in meta.items() if k != 'revisions'}, ensure_ascii=False))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=SOURCE)
    parser.add_argument('--reference', type=Path, default=REFERENCE)
    args = parser.parse_args()
    try:
        export(args.output, args.reference)
    except subprocess.CalledProcessError as exc:
        raise SystemExit(exc.stderr.strip()) from exc
