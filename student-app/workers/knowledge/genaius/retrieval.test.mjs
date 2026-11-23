import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLexicalIndex, lexicalSearch } from './lexical.mjs';
import { indexReadiness } from '../../../apps/api/src/genaius/index-health.mjs';
import { bm25, denseRank, getPassage, loadIndex } from '../../../apps/api/src/genaius/retrieval.mjs';

const passages = [{ id: 'p1', title: '학사', text: '수강신청 신청 일정' }, { id: 'p2', title: '학사', text: '졸업 절차' }];
const hash = data => createHash('sha256').update(data).digest('hex');

test('BM25 aggregates the ten rewrites once and returns only matching passages', () => {
  const inverted = createLexicalIndex(passages);
  assert.deepEqual(lexicalSearch(inverted, ['수강'], 10).map(([i]) => i), [0]);
  assert.deepEqual(lexicalSearch(inverted, ['수강', '수강'], 10), lexicalSearch(inverted, ['수강'], 10));
  assert.deepEqual(lexicalSearch(inverted, ['constructor'], 10), []);
  assert.equal(lexicalSearch(inverted, ['학사'], 1).length, 1);
});

test('published index is bound to manifest, file sizes, dimensions and source IDs', async t => {
  const base = await mkdtemp(join(tmpdir(), 'genaius-index-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const previous = { dir: process.env.GENAIUS_INDEX_DIR, generation: process.env.GENAIUS_INDEX_GENERATION };
  t.after(() => {
    for (const [key, value] of [['GENAIUS_INDEX_DIR', previous.dir], ['GENAIUS_INDEX_GENERATION', previous.generation]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.GENAIUS_INDEX_DIR = base;
  delete process.env.GENAIUS_INDEX_GENERATION;
  const data = { 'passages.json': Buffer.from(JSON.stringify(passages)),
    'lexical.json': Buffer.from(JSON.stringify(createLexicalIndex(passages))),
    'lane-1.f32': Buffer.alloc(2 * 2 * 4), 'lane-2.f32': Buffer.alloc(2 * 3 * 4) };
  const files = Object.fromEntries(Object.entries(data).map(([name, bytes]) =>
    [name, { sha256: hash(bytes), bytes: bytes.length }]));
  const metadata = { format: 1, sourceRevision: 'f'.repeat(64), corpusCount: 2, noticeCount: 1, partCount: 1,
    models: [1, 2].map(lane => ({ lane, id: 'fixture' + lane, revision: 'fixture', dimension: lane + 1 })) };
  const manifest = Buffer.from(JSON.stringify({ metadata, files }));
  const generation = hash(manifest);
  const dir = join(base, generation);
  await mkdir(dir);
  await Promise.all(Object.entries({ ...data, 'manifest.json': manifest }).map(([name, bytes]) => writeFile(join(dir, name), bytes)));
  await writeFile(join(base, 'current.json'), JSON.stringify({ generation }));
  const index = await loadIndex();
  assert.equal((await indexReadiness()).ready, true);
  assert.deepEqual(bm25(index, ['절차'], 10).map(r => r.id), ['p2']);
  assert.equal(getPassage(index, 'p1').text, passages[0].text);
  assert.equal(getPassage(index, 'unknown'), null);
  assert.deepEqual(await denseRank(index, 1, 'test', []), []);
  await assert.rejects(denseRank(index, 1, 'test', ['unknown']), /Unknown lexical/);
  const abort = AbortSignal.abort();
  await assert.rejects(denseRank(index, 1, 'test', ['p1'], { signal: abort }), { name: 'AbortError' });
  await rename(join(dir, 'lane-2.f32'), join(dir, 'missing.f32'));
  assert.deepEqual(await indexReadiness(), { ready: false });
  process.env.GENAIUS_INDEX_GENERATION = '../../outside';
  assert.deepEqual(await indexReadiness(), { ready: false });
  await assert.rejects(loadIndex(), /Invalid GenAIus/);
});
