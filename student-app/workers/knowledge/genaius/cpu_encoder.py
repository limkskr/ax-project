"""CPU text forward passes for the two pinned BF16 safetensors checkpoints."""

import json
import struct

import numpy as np
from tokenizers import Tokenizer


def unpack_bf16(bits):
    return (bits.astype(np.uint32) << 16).view(np.float32)


def bf16(x):
    """Round FP32 activations to nearest-even BF16, retaining BLAS-compatible storage."""
    bits = x.view(np.uint32)
    return ((bits + 0x7FFF + ((bits >> 16) & 1)) & 0xFFFF0000).view(np.float32)


class TextWeights:
    def __init__(self, path, prefix):
        with path.open('rb') as file:
            header_size = struct.unpack('<Q', file.read(8))[0]
            if header_size > 100_000_000:
                raise ValueError('Invalid safetensors header size')
            header = json.loads(file.read(header_size))
        data = np.memmap(path, mode='r', dtype='u1', offset=8 + header_size)
        self.weights = {}
        for name, info in header.items():
            if name == '__metadata__' or not name.startswith(prefix):
                continue
            key = name.removeprefix(prefix)
            start, end = info['data_offsets']
            if info['dtype'] != 'BF16' or not 0 <= start < end <= len(data):
                raise ValueError(f'Unexpected checkpoint tensor {name}')
            bits = data[start:end].view('<u2').reshape(info['shape'])
            # A query reads only a few rows of the large input vocabulary.
            if key == 'embed_tokens.weight':
                self.embeddings = bits
            else:
                self.weights[key] = unpack_bf16(bits)

    def linear(self, x, name):
        return bf16(x @ self.weights[name + '.weight'].T)

    def norm(self, x, name=None):
        normed = x / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + np.float32(1e-6))
        if name is not None:
            normed = normed * self.weights[name + '.weight']
        return bf16(normed)


def gelu(x):
    return bf16(0.5 * x * (1 + np.tanh(np.sqrt(np.float32(2 / np.pi)) * (x + 0.044715 * x**3))))


def rotate(x, theta, gemma):
    length, _, width = x.shape
    inv_freq = np.float32(theta) ** (-np.arange(0, width, 2, dtype=np.float32) / width)
    angle = np.arange(length, dtype=np.float32)[:, None, None] * inv_freq
    cos, sin = np.cos(angle), np.sin(angle)
    left, right = np.split(x, 2, axis=-1)
    if gemma:
        cos, sin = bf16(cos), bf16(sin)
        return bf16(
            np.concatenate(
                (bf16(left * cos) - bf16(right * sin), bf16(right * cos) + bf16(left * sin)), axis=-1
            )
        )
    return bf16(np.concatenate((left * cos - right * sin, right * cos + left * sin), axis=-1))


class CpuEncoder:
    """Compute each sequence independently, omitting right-padding positions."""

    def __init__(self, lane, path):
        self.lane = lane
        config = json.loads((path / 'config.json').read_text())
        self.config = config if lane == 1 else config['text_config']
        self.media_ids = [
            config[k] for k in ('image_token_id', 'audio_token_id', 'video_token_id') if k in config
        ]
        self.tokenizer = Tokenizer.from_file(str(path / 'tokenizer.json'))
        self.w = TextWeights(path / 'model.safetensors', '' if lane == 1 else 'language_model.')

    def attention(self, x, layer, mask):
        c, w = self.config, self.w
        prefix = f'layers.{layer}.self_attn.'
        gemma = self.lane == 2
        override = c.get('per_layer_config', {}).get(f'{layer:02}', {})
        width = override.get('head_dim', c['head_dim'])
        heads = override.get('num_attention_heads', c['num_attention_heads'])
        kv = override.get('num_key_value_heads', c['num_key_value_heads'])
        q = w.norm(w.linear(x, prefix + 'q_proj').reshape(-1, heads, width), prefix + 'q_norm')
        k = w.norm(w.linear(x, prefix + 'k_proj').reshape(-1, kv, width), prefix + 'k_norm')
        v = w.linear(x, prefix + 'v_proj').reshape(-1, kv, width)
        if gemma:
            v = w.norm(v)
            theta = c['rope_parameters'][c['layer_types'][layer]]['rope_theta']
        else:
            theta = c['rope_theta']
        q = rotate(q, theta, gemma).transpose(1, 0, 2)
        k = np.repeat(rotate(k, theta, gemma).transpose(1, 0, 2), heads // kv, axis=0)
        v = np.repeat(v.transpose(1, 0, 2), heads // kv, axis=0)
        # Bound transient memory for the full 2,048-token input budget.
        result = np.empty_like(q)
        for start in range(0, len(x), 128):
            region = slice(start, start + 128)
            scores = q[:, region] @ k.transpose(0, 2, 1)
            if not gemma:
                scores *= width**-0.5
            if mask is not None:
                scores = np.where(mask[region], scores, -np.inf)
            probs = np.exp(scores - scores.max(axis=-1, keepdims=True))
            result[:, region] = (probs / probs.sum(axis=-1, keepdims=True)) @ v
        return w.linear(bf16(result.transpose(1, 0, 2).reshape(len(x), -1)), prefix + 'o_proj')

    def forward(self, text, token_limit):
        ids = self.tokenizer.encode(text).ids
        if len(ids) > token_limit:
            raise ValueError('Embedding input exceeds configured token budget')
        if not ids:
            raise ValueError('Empty token sequence')
        c, w = self.config, self.w
        gemma = self.lane == 2
        if gemma:
            ids = [c['pad_token_id'] if i in self.media_ids else i for i in ids]
        x = unpack_bf16(w.embeddings[ids])
        positions = np.arange(len(ids))
        if gemma:
            x = bf16(x * bf16(np.array(c['hidden_size'] ** 0.5, dtype=np.float32)))
            per_layer = w.linear(x, 'ple.per_layer_model_projection')
            per_layer = bf16(per_layer * np.float32(c['hidden_size'] ** -0.5))
            per_layer = w.norm(
                per_layer.reshape(len(x), c['num_hidden_layers'], -1), 'ple.per_layer_projection_norm'
            )
            sliding = np.abs(positions[:, None] - positions) <= c['sliding_window']
        else:
            causal = positions[:, None] >= positions
        for i in range(c['num_hidden_layers']):
            prefix = f'layers.{i}.'
            mask = (sliding if c['layer_types'][i] == 'sliding_attention' else None) if gemma else causal
            attn = self.attention(w.norm(x, prefix + 'input_layernorm'), i, mask)
            if gemma:
                attn = w.norm(attn, prefix + 'post_attention_layernorm')
            x = bf16(x + attn)
            h = w.norm(x, prefix + ('pre_feedforward_layernorm' if gemma else 'post_attention_layernorm'))
            gate = w.linear(h, prefix + 'mlp.gate_proj')
            gate = gelu(gate) if gemma else bf16(gate / (1 + np.exp(-np.clip(gate, -80, 80))))
            ff = w.linear(bf16(gate * w.linear(h, prefix + 'mlp.up_proj')), prefix + 'mlp.down_proj')
            if gemma:
                x = bf16(x + w.norm(ff, prefix + 'post_feedforward_layernorm'))
                ple = prefix + 'ple_block.'
                gate = gelu(w.linear(x, ple + 'per_layer_input_gate'))
                h = w.linear(bf16(gate * per_layer[:, i]), ple + 'per_layer_projection')
                x = bf16(
                    bf16(x + w.norm(h, ple + 'post_per_layer_input_norm'))
                    * w.weights[prefix + 'layer_scalar']
                )
            else:
                x = bf16(x + ff)
        x = w.norm(x, 'norm')
        pooled = w.linear(x, 'embedding_projection').mean(axis=0) if gemma else x[-1]
        return pooled / np.linalg.norm(pooled)
