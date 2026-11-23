import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { endianness } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { lexicalSearch } from '../../../../workers/knowledge/genaius/lexical.mjs';
import { checkedManifest, indexLocation } from './index-health.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const encoder = join(root, 'workers/knowledge/genaius/encoder.py');
const defaultPython = join(root, 'apps/api/data/retrieval/venv/bin/python');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let cached;
let activeWorker;

function floats(bytes) {
  if (bytes.byteLength % 4) throw new Error('Invalid size for a float32 vector');
  if (endianness() === 'LE' && bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }
  const result = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < result.length; i += 1) result[i] = bytes.readFloatLE(i * 4);
  return result;
}

async function readGeneration(folder, generation) {
  const { metadata, files } = await checkedManifest(folder, generation);
  async function checked(name) {
    const bytes = await readFile(join(folder, name));
    if (files[name]?.bytes !== bytes.length || files[name].sha256 !== sha(bytes)) {
      throw new Error('GenAIus index file failed verification: ' + name);
    }
    return bytes;
  }
  const [corpus, inverted, lane1, lane2] = await Promise.all(
    ['passages.json', 'lexical.json', 'lane-1.f32', 'lane-2.f32'].map(checked));
  const passages = JSON.parse(corpus);
  const lexical = JSON.parse(inverted);
  const rows = new Map(passages.map((p, i) => [p.id, i]));
  const filesByArticle = new Map();
  for (const passage of passages) {
    if (passage.role !== 'attachment' || !passage.fileName || !passage.url) continue;
    let files = filesByArticle.get(passage.articleId);
    if (!files) filesByArticle.set(passage.articleId, files = new Map());
    files.set(passage.url, { fileName: passage.fileName, url: passage.url });
  }
  const attachments = new Map(Array.from(filesByArticle, ([articleId, files]) => [articleId, [...files.values()]]));
  const matrices = [floats(lane1), floats(lane2)];
  if (!passages.length || rows.size !== metadata.corpusCount || rows.size !== passages.length ||
      lexical.lengths.length !== rows.size || matrices.some((m, i) => m.length !== rows.size * metadata.models[i].dimension)) {
    throw new Error('GenAIus index row count or embedding dimension mismatch');
  }
  return { generation, metadata, passages, rows, matrices, lexical, attachments };
}

/** Load the last fully published offline index. Existing runs keep their immutable generation. */
export async function loadIndex() {
  const { generation, folder } = await indexLocation();
  if (cached?.folder !== folder) {
    const promise = readGeneration(folder, generation);
    cached = { folder, promise };
    promise.catch(() => { if (cached?.promise === promise) cached = undefined; });
  }
  return cached.promise;
}

export function getPassage(index, id) {
  return index.passages[index.rows.get(id)] ?? null;
}

/** Both expansion branches call the same frozen inverted index independently. */
export function bm25(index, queries, limit = 2000) {
  return lexicalSearch(index.lexical, queries, limit).map(([row, score]) => ({ id: index.passages[row].id, score }));
}

function startWorker() {
  const env = Object.fromEntries(['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'HF_HOME', 'GENAIUS_ENCODER_BACKEND', 'OPENBLAS_NUM_THREADS']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot;
    env.PYTHONUTF8 = '1';
  }
  const child = spawn(process.env.GENAIUS_PYTHON || defaultPython, ['-u', encoder, 'serve'], {
    env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = { child, pending: new Map(), timer: null };
  let stderr = '';

  const streams = [child, child.stdin, child.stdout, child.stderr];
  function keepAlive(needed) {
    for (const stream of streams) needed ? stream.ref?.() : stream.unref?.();
  }
  function stop(error) {
    clearTimeout(state.timer);
    if (activeWorker === state) activeWorker = undefined;
    for (const request of [...state.pending.values()]) request.finish(error);
    if (!child.killed) child.kill();
    keepAlive(false);
  }
  state.stop = stop;
  state.idle = () => {
    if (state.pending.size || activeWorker !== state) return;
    keepAlive(false);
    clearTimeout(state.timer);
    state.timer = setTimeout(() => stop(new Error('Embedding worker idle')), 5 * 60_000);
    state.timer.unref();
  };
  state.busy = () => { clearTimeout(state.timer); keepAlive(true); };
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-2000); });
  child.on('error', err => stop(new Error('Could not start local embedding worker', { cause: err })));
  child.stdin.on('error', err => stop(new Error('Local embedding worker input closed', { cause: err })));
  child.on('close', code => {
    const last = stderr.trim().split('\n').at(-1) || '';
    stop(new Error(`Local embedding worker exited (${code})${last ? ': ' + last : ''}`));
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch { stop(new Error('Invalid response from local embedding worker')); return; }
    const pending = state.pending.get(message.requestId);
    if (message.event === 'encoding') { pending?.onPhase?.('encoding'); return; }
    if (pending) pending.finish(message.error ? new Error(message.error) : null, message);
  });
  activeWorker = state;
  return state;
}

function queryVector(model, query, signal, onPhase) {
  signal?.throwIfAborted();
  const state = activeWorker ?? startWorker();
  if (state.pending.size >= 64) throw new Error('Local embedding queue is full');
  const requestId = randomUUID();
  state.busy();
  return new Promise((resolvePromise, reject) => {
    let timer;
    function finish(error, message) {
      if (!state.pending.delete(requestId)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      state.idle();
      if (error) { reject(error); return; }
      try {
        if (message.model !== model.id || message.revision !== model.revision || typeof message.vector !== 'string') {
          throw new Error('Query encoder does not match the frozen document index');
        }
        const vector = floats(Buffer.from(message.vector, 'base64'));
        const norm = vector.reduce((sum, value) => sum + value * value, 0);
        if (vector.length !== model.dimension || !Number.isFinite(norm) || Math.abs(norm - 1) > .001) {
          throw new Error('Local embedding worker returned an invalid vector');
        }
        resolvePromise(vector);
      } catch (err) { reject(err); }
    }
    function abort() {
      finish(signal.reason ?? new Error('Embedding request aborted'));
      if (state.pending.size === 0) state.stop(new Error('Embedding request aborted'));
    }
    state.pending.set(requestId, { finish, onPhase });
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => state.stop(new Error('Local embedding worker timed out')), 90_000);
    onPhase?.('encoder_queue');
    state.child.stdin.write(JSON.stringify({ requestId, lane: model.lane, model: model.id,
      revision: model.revision, query, ...(onPhase && { reportProgress: true }) }) + '\n');
  });
}

/** Embed the actual semantic rewrite, then score only the supplied lexical candidate union. */
export async function denseRank(index, lane, semanticQuery, ids, { signal, onPhase } = {}) {
  signal?.throwIfAborted();
  if (![1, 2].includes(lane)) throw new RangeError('Invalid dense retrieval lane');
  if (typeof semanticQuery !== 'string' || !semanticQuery.trim() || !Array.isArray(ids)) {
    throw new TypeError('A semantic query and candidate ID array are required');
  }
  const rows = [...new Set(ids)].map(id => {
    if (!index.rows.has(id)) throw new Error('Unknown lexical candidate ID');
    return index.rows.get(id);
  });
  if (!rows.length) return [];
  const spec = index.metadata.models[lane - 1];
  const vector = await queryVector(spec, semanticQuery, signal, onPhase);
  onPhase?.('scoring');
  signal?.throwIfAborted();
  const matrix = index.matrices[lane - 1];
  return rows.map(row => {
    let score = 0;
    const start = row * vector.length;
    for (let i = 0; i < vector.length; i += 1) score += matrix[start + i] * vector[i];
    return { row, score };
  }).sort((a, b) => b.score - a.score || a.row - b.row)
    .map(({ row, score }) => ({ id: index.passages[row].id, score }));
}

export function closeRetrievalWorker() {
  activeWorker?.stop(new Error('Embedding worker closed'));
}
