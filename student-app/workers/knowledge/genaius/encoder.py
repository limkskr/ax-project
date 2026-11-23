"""Local-only, pinned text encoders shared by the offline builder and query worker."""
import argparse
import base64
from functools import lru_cache
import json
import os
from pathlib import Path
import sys

os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', TOKENIZERS_PARALLELISM='false')
from export_source import ROOT
BACKEND = os.environ.get('GENAIUS_ENCODER_BACKEND', 'mlx' if sys.platform == 'darwin' else 'cpu')
if BACKEND not in ('mlx', 'cpu'):
    raise ValueError('GENAIUS_ENCODER_BACKEND must be mlx or cpu')
if BACKEND == 'cpu':
    os.environ.setdefault('OPENBLAS_NUM_THREADS', '2')
import numpy as np

MODELS = {
    1: {'lane': 1, 'id': 'Qwen/Qwen3-Embedding-0.6B', 'revision': '97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3',
        'dimension': 1024, 'pooling': 'last non-padding token',
        'queryInstruction': 'Instruct: Retrieve university notice passages that answer the question.\nQuery: {query}',
        'documentInstruction': '{title}\n{text}'},
    2: {'lane': 2, 'id': 'mlx-community/embeddinggemma-2-bf16',
        'revision': '1a4ffddb7905d3f63486748deabe091a01fb6201',
        'baseModel': 'google/embeddinggemma-2', 'baseRevision': '914f7f89142e33e77833254d9c9b90c3cef7303b',
        'dimension': 768, 'pooling': 'attention-mask-weighted mean',
        'queryInstruction': 'task: search result | query: {query}',
        'documentInstruction': 'title: {title} | text: {text}'}
}
for model in MODELS.values():
    model.update(similarity='cosine (unit-normalized float32 dot product)', runtime='MLX' if BACKEND == 'mlx' else 'NumPy CPU',
                 maxInputTokens=2048)


def model_path(lane):
    model = MODELS[lane]
    home = Path(os.environ.get('HF_HOME', Path.home() / '.cache/huggingface')) / 'hub'
    for cache in (ROOT / 'apps/api/data/genaius/hub', ROOT / 'apps/api/data/retrieval/huggingface/hub', home):
        snapshot = cache / ('models--' + model['id'].replace('/', '--')) / 'snapshots' / model['revision']
        if (snapshot / 'model.safetensors').is_file():
            return snapshot
    raise FileNotFoundError(f"Missing pinned local model {model['id']}@{model['revision']}")


@lru_cache(maxsize=2)
def load_encoder(lane):
    path = model_path(lane)
    if BACKEND == 'cpu':
        from cpu_encoder import CpuEncoder
        return CpuEncoder(lane, path)
    from transformers import AutoTokenizer
    from mlx_vlm.embedding_loader import load_embedding_model
    tokenizer = AutoTokenizer.from_pretrained(path, trust_remote_code=False, local_files_only=True)
    tokenizer.padding_side = 'right'
    return tokenizer, load_embedding_model(path)


def mlx_encode(lane, texts):
    import mlx.core as mx
    tokenizer, model = load_encoder(lane)
    spec = MODELS[lane]
    inputs = tokenizer(texts, padding=True, truncation=False, return_tensors='np')
    if inputs['input_ids'].shape[1] > spec['maxInputTokens']:
        raise ValueError('Embedding input exceeds configured token budget')
    result = model(input_ids=mx.array(inputs['input_ids']), attention_mask=mx.array(inputs['attention_mask']))
    return np.asarray(result.text_embeds.astype(mx.float32))


def encode(lane, texts):
    spec = MODELS[lane]
    if BACKEND == 'cpu':
        model = load_encoder(lane)
        vectors = np.stack([model.forward(text, spec['maxInputTokens']) for text in texts])
    else:
        vectors = mlx_encode(lane, texts)
    if vectors.shape != (len(texts), spec['dimension']) or not np.isfinite(vectors).all():
        raise ValueError('Invalid model output')
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    if not np.all((norms > 0.95) & (norms < 1.05)):
        raise ValueError('Unexpected embedding norm')
    return np.ascontiguousarray(vectors / norms, dtype='<f4')


def serve():
    for line in sys.stdin:
        request_id = None
        try:
            request = json.loads(line)
            request_id = request['requestId']
            lane = request['lane']
            model = MODELS[lane]
            if request.get('revision') != model['revision'] or request.get('model') != model['id']:
                raise ValueError('Query and document encoders are not the same revision')
            query = request['query']
            if not isinstance(query, str) or not query.strip():
                raise ValueError('Empty semantic query')
            if request.get('reportProgress') is True:
                print(json.dumps({'requestId': request_id, 'event': 'encoding'}), flush=True)
            vector = encode(lane, [model['queryInstruction'].format(query=query)])[0]
            response = {'requestId': request_id, 'model': model['id'], 'revision': model['revision'],
                        'vector': base64.b64encode(vector.tobytes()).decode('ascii')}
        except Exception as exc:
            print(type(exc).__name__ + ': ' + str(exc), file=sys.stderr, flush=True)
            response = {'requestId': request_id, 'error': 'Local query embedding failed (' + type(exc).__name__ + ')'}
        print(json.dumps(response, separators=(',', ':')), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['serve'])
    parser.parse_args()
    serve()
