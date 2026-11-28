#!/usr/bin/env python3
"""Package an Expo release or the exact two offline embedding snapshots for EC2."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
API = ROOT / 'apps/api'
INDEX = API / 'data/genaius/index'
MOBILE = ROOT / 'apps/mobile'


def add_file(archive, source, destination):
    if not source.is_file():
        raise FileNotFoundError(source)
    with source.open('rb') as stream:
        entry = tarfile.TarInfo(str(destination))
        entry.size = source.stat().st_size
        entry.mode = 0o644
        archive.addfile(entry, stream)


def index_files():
    generation = json.loads((INDEX / 'current.json').read_bytes())['generation']
    if not re.fullmatch('[a-f0-9]{64}', generation):
        raise ValueError('Invalid index generation')
    manifest = INDEX / generation / 'manifest.json'
    if hashlib.sha256(manifest.read_bytes()).hexdigest() != generation:
        raise ValueError('Invalid index manifest digest')
    metadata = json.loads(manifest.read_bytes())
    files = [manifest, INDEX / 'current.json']
    for name in ('passages.json', 'lexical.json', 'lane-1.f32', 'lane-2.f32'):
        path = manifest.parent / name
        if hashlib.sha256(path.read_bytes()).hexdigest() != metadata['files'][name]['sha256']:
            raise ValueError(f'Invalid index asset digest: {name}')
        files.append(path)
    return files, metadata['metadata']['models']


def release(archive, workdir):
    web = workdir / 'web'
    env = {key: value for key, value in os.environ.items() if not key.startswith('EXPO_PUBLIC_')}
    metro_tmp = workdir / 'metro'
    metro_tmp.mkdir()
    # Metro can reuse a transform containing an earlier inlined EXPO_PUBLIC_API_URL.
    env.update(TMPDIR=str(metro_tmp), CI='1', EXPO_NO_DOTENV='1', EXPO_NO_TELEMETRY='1', EXPO_OFFLINE='1', EXPO_PUBLIC_API_URL='/')
    subprocess.run([MOBILE / 'node_modules/.bin/expo', 'export', '--platform', 'web',
                    '--clear', '--max-workers', '2', '--output-dir', web], check=True, cwd=MOBILE, env=env)
    if not (web / 'index.html').is_file():
        raise ValueError('Missing Expo entry point')
    for path in sorted(web.rglob('*')):
        if path.is_file():
            add_file(archive, path, path.relative_to(workdir))

    files, _ = index_files()
    files += [API / 'src' / (name + '.mjs') for name in ('server', 'chat', 'config', 'groq', 'chat-intent', 'errors')]
    files += sorted((API / 'src/genaius').glob('*.mjs'))
    files += [MOBILE / 'src/catalog/catalog.json', MOBILE / 'src/evaluation/questions.json', MOBILE / 'src/evaluation/retired-scripts.json']
    files += [ROOT / 'workers/knowledge/genaius' / name for name in
              ('encoder.py', 'cpu_encoder.py', 'requirements-cpu.txt', 'cpu-models.sha256', 'export_source.py', 'lexical.mjs')]
    files += [ROOT / 'infra/aws' / name for name in ('Caddyfile', 'kit-ai.service', 'install.sh', 'team-user.sh', 'check-retrieval.mjs')]
    for path in files:
        add_file(archive, path, path.relative_to(ROOT))


def model_files(archive):
    _, models = index_files()
    caches = [API / 'data/genaius/hub', API / 'data/retrieval/huggingface/hub',
              Path(os.environ.get('HF_HOME', Path.home() / '.cache/huggingface')) / 'hub']
    for model in models:
        if not re.fullmatch(r'[\w.-]+/[\w.-]+', model['id']) or not re.fullmatch('[a-f0-9]{40}', model['revision']):
            raise ValueError('Invalid model ID or revision')
        snapshot = Path('models--' + model['id'].replace('/', '--')) / 'snapshots' / model['revision']
        origin = next((cache / snapshot for cache in caches if (cache / snapshot / 'model.safetensors').is_file()), None)
        if origin is None:
            raise FileNotFoundError(snapshot)
        for name in ('config.json', 'tokenizer.json', 'model.safetensors'):
            add_file(archive, origin / name, Path('hub') / snapshot / name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', choices=('release', 'models'))
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as staging:
        work = Path(staging).resolve()
        partial = work / 'bundle'
        with tarfile.open(partial, 'w:gz' if args.target == 'release' else 'w:') as archive:
            if args.target == 'release':
                release(archive, work)
            else:
                model_files(archive)
        partial.chmod(0o600)
        os.replace(partial, args.output)
    print(args.output.resolve())
