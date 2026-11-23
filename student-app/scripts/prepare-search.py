"""Prepare pinned CPU encoders and a small fictitious Korean notice for local development."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
WORKERS = ROOT / 'workers/knowledge/genaius'
sys.path.insert(0, str(WORKERS))
os.environ['GENAIUS_ENCODER_BACKEND'] = 'cpu'
os.environ.setdefault('HF_HOME', str(ROOT / 'apps/api/data/genaius'))
from huggingface_hub import hf_hub_download


def prepare_models():
    cache = Path(os.environ['HF_HOME']) / 'hub'
    for line in (WORKERS / 'cpu-models.sha256').read_text().splitlines():
        expected, relative = line.split()
        repo, _, revision, filename = Path(relative).parts
        path = cache / relative
        if not path.is_file():
            hf_hub_download('/'.join(repo.split('--')[1:]), filename, revision=revision, cache_dir=cache)
        with path.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
                raise ValueError(f'Checkpoint SHA-256 mismatch: {path}')
    print('Verified both embedding models.')


def prepare_index():
    from build_index import MODELS, encode_documents, file_sha, write_json
    base = ROOT / 'apps/api/data/genaius/index'
    base.mkdir(parents=True, exist_ok=True)
    if (base / 'current.json').exists():
        print('Keeping the existing index:', base)
        return
    title = '[개발 예제] 모의 프로젝트 실습실 예약'
    texts = ['모의 프로젝트 실습실은 사용일 이틀 전까지 실습지원실에 예약 신청서를 제출해 예약합니다.',
             '모의 프로젝트 실습실 예약을 취소하려면 사용일 전날까지 실습지원실에 알려 주세요.']
    digest = hashlib.sha256('\n'.join(texts).encode()).hexdigest()
    stamp = '2026-11-23T00:00:00Z'
    passages = []
    for i, text in enumerate(texts, 1):
        block = f'demo-paragraph-{i}'
        passages.append(dict(id=block, blockId=block, blockIds=[block], partId='demo-body', articleId='demo',
                             role='body', title=title, location=f'개발 예제 본문 {i}문단', text=text, fileName=None,
                             url='https://example.org/', articleUrl='https://example.org/', fetchedAt=stamp,
                             publishedAt=stamp, originalSha256=digest, sourceCells=[]))
    with tempfile.TemporaryDirectory(dir=base) as work:
        stage = Path(work) / 'generation'
        stage.mkdir()
        write_json(stage / 'passages.json', passages)
        subprocess.run(['node', WORKERS / 'lexical.mjs', stage / 'passages.json', stage / 'lexical.json'], check=True)
        for lane in MODELS:
            encode_documents(lane, passages, stage / f'lane-{lane}.f32', 1)
        files = {p.name: {'bytes': p.stat().st_size, 'sha256': file_sha(p)} for p in stage.iterdir()}
        settings = json.loads((stage / 'lexical.json').read_bytes())['settings']
        metadata = dict(format=1, sourceRevision=digest, batchId='synthetic-practice', corpusCount=len(texts),
                        partCount=1, noticeCount=1, collectedAt=stamp, models=list(MODELS.values()), bm25=settings)
        write_json(stage / 'manifest.json', {'metadata': metadata, 'files': files})
        generation = file_sha(stage / 'manifest.json')
        if not (base / generation).exists():
            stage.rename(base / generation)
        write_json(base / 'current.json', {'generation': generation})
    print('Local sample index ready:', title)


if __name__ == '__main__':
    prepare_models()
    prepare_index()
