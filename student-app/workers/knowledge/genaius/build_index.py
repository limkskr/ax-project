"""Build a versioned BM25 and two-model dense index from an exported cloud snapshot."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from encoder import MODELS, encode
import numpy as np
from export_source import DATA, REFERENCE, SOURCE, fingerprint, verify, write_json
from passages import make_corpus

HERE = Path(__file__).resolve().parent


def file_sha(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def encode_documents(lane, passages, path, batch_size):
    spec = MODELS[lane]
    texts = []
    for p in passages:
        title = ' · '.join(v for v in [p['title'], p['fileName']] if v)
        texts.append(spec['documentInstruction'].format(title=title, text=p['text']))
    matrix = np.empty((len(texts), spec['dimension']), dtype='<f4')
    # Short, similarly sized sequences reduce padding. Matrix rows stay in frozen passage order.
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
    for first in range(0, len(texts), batch_size):
        batch = order[first:first + batch_size]
        matrix[batch] = encode(lane, [texts[i] for i in batch])
        if first and first % (batch_size * 15) == 0:
            print(f"{spec['id']} {first + len(batch)}/{len(order)}", flush=True)
    if not np.allclose(np.linalg.norm(matrix, axis=1), 1, atol=1e-4):
        raise ValueError('Corpus matrix contains a non-unit vector')
    matrix.tofile(path)


def build(source_path, index_root, batch_size):
    if batch_size < 1:
        raise ValueError('Batch size must be positive')
    source = json.loads(source_path.read_text())
    meta = source['metadata']
    if meta['readOnly'] != 'on' or meta['tls'] is not True:
        raise ValueError('Source is missing the verified read-only TLS connection record')
    compare = json.loads(REFERENCE.read_text()) if REFERENCE.is_file() else None
    verify(source['notices'], compare)
    rebuilt = [{key: r[key] for key in ('articleId', 'buildId', 'revisionId', 'inputHash',
                                         'contentHash', 'documentSha256', 'originals')} for r in source['notices']]
    if rebuilt != meta['revisions'] or fingerprint(rebuilt) != meta['sourceRevision']:
        raise ValueError('Exported revisions or original hashes changed')
    passages, coverage = make_corpus(source)
    index_root.mkdir(parents=True, exist_ok=True)
    partial = Path(tempfile.mkdtemp(prefix='.building-', dir=index_root))
    try:
        write_json(partial / 'passages.json', passages)
        subprocess.run(['node', HERE / 'lexical.mjs', partial / 'passages.json', partial / 'lexical.json'], check=True)
        settings = json.loads((partial / 'lexical.json').read_text())['settings']
        print(f"{meta['noticeCount']} notices / {meta['partCount']} parts / {len(passages)} passages", flush=True)
        durations = {}
        for lane in MODELS:
            start = time.monotonic()
            encode_documents(lane, passages, partial / f'lane-{lane}.f32', batch_size)
            durations[str(lane)] = round(time.monotonic() - start, 3)
        files = {p.name: {'sha256': file_sha(p), 'bytes': p.stat().st_size} for p in sorted(partial.iterdir())}
        metadata = {**meta, 'builtAt': datetime.now(timezone.utc).isoformat(), 'models': list(MODELS.values()),
                    'bm25': settings, 'corpusCount': len(passages), 'coverage': coverage,
                    'indexingSecondsByLane': durations, 'format': 1}
        write_json(partial / 'manifest.json', {'metadata': metadata, 'files': files})
        generation = file_sha(partial / 'manifest.json')
        published = index_root / generation
        if not published.exists():
            partial.rename(published)
        # Readers see either a complete prior generation or this fully hashed generation.
        write_json(index_root / 'current.json', {'generation': generation})
        print(json.dumps({'generation': generation, 'sourceRevision': meta['sourceRevision'],
                          'passages': len(passages), 'indexingSeconds': durations}), flush=True)
    finally:
        if partial.exists():
            shutil.rmtree(partial)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=SOURCE)
    parser.add_argument('--index-root', type=Path, default=DATA / 'index')
    parser.add_argument('--batch-size', type=int, default=8)
    args = parser.parse_args()
    build(args.source, args.index_root, args.batch_size)
