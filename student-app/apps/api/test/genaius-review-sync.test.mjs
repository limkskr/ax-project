import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createReviewSync } from '../src/genaius/review-sync.mjs';
import { archiveRun } from '../src/genaius/trace.mjs';
import { prepareChat } from '../src/chat.mjs';
import { createApiServer } from '../src/server.mjs';
import { importReviewedRun } from '../scripts/sync-genaius-review.mjs';

const benchmark = JSON.parse(await readFile(new URL('../../mobile/src/evaluation/__fixtures__/catalog.json', import.meta.url), 'utf8'));
const script = benchmark.conversations[0];
const secret = 'test-secret-site-access-12345';
const writer = 'test-secret-writer-54321';
const secretGroq = 'test-secret-groq-987';
const settings = { apiKey: secretGroq, model: 'unit-test', timeoutMs: 1000 };
const enabled = { ...settings, genaiusReviewToken: secret, genaiusReviewWriteKey: writer };
const meta = (runId, n, startedAt) => ({ runId, startedAt, benchmarkId: benchmark.id,
  conversationId: script.id, turnId: script.turns[n - 1].id });
function answer(n, history = []) {
  const question = script.turns[n - 1].question;
  const reply = '서버에서 실제로 반환한 테스트 답변 ' + n;
  const trace = { id: randomUUID(), pipeline: 'genaius', question, status: 'completed', elapsedMs: n,
    steps: [{ id: 'lexical', input: { question, history } }, { id: 'answer', model: 'unit-test-served', output: { reply, sources: [] } }] };
  return { reply, model: 'unit-test-served', sources: [], trace };
}
const message = n => ({ role: 'user', content: script.turns[n - 1].question });
const acknowledgement = payload => ({ ok: true, runId: payload.runId, conversationId: payload.conversationId,
  ordinal: payload.ordinal, traceId: (payload.turn ?? payload.failure).trace.id });
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kit-review-sync-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('only exact scripted prefixes with locally confirmed replies enter the private outbox', async t => {
  const directory = await temporary(t);
  const publisher = createReviewSync({ catalog: benchmark, directory, getConfig: () => settings, fetchImpl: () => assert.fail('offline') });
  t.after(() => publisher.close());
  const run = randomUUID(), started = new Date().toISOString();
  const first = answer(1), second = answer(2);
  const firstMeta = meta(run, 1, started), secondMeta = meta(run, 2, started);
  const firstMessages = [message(1)], next = [message(1), { role: 'assistant', content: first.reply }, message(2)];
  for (const bad of [undefined, {}, { ...firstMeta, benchmarkId: 'private' }, { ...firstMeta, runId: '../my-name' },
    { ...firstMeta, privateText: 'student' }, { ...firstMeta, startedAt: 'today' }, { ...firstMeta, turnId: randomUUID() }])
    assert.equal((await publisher.record(bad, firstMessages, first)).status, 'not_eligible');
  assert.equal((await publisher.record(firstMeta, [{ role: 'user', content: '개인 질문' }], first)).status, 'not_eligible');
  assert.equal((await publisher.record(secondMeta, next, second)).reason, 'unconfirmed_history');
  assert.equal((await publisher.record(firstMeta, firstMessages, first)).status, 'queued');
  assert.equal((await publisher.record(firstMeta, firstMessages, first)).status, 'already_queued');
  assert.equal((await publisher.record({ ...firstMeta, runId: randomUUID() }, firstMessages, first)).reason, 'trace_scope_mismatch');
  assert.equal((await publisher.record(secondMeta, [message(1), { role: 'assistant', content: '사적 정보' }, message(2)], second)).reason, 'unconfirmed_history');
  assert.equal((await publisher.record({ ...secondMeta, startedAt: '2026-11-20T00:00:00.000Z' }, next, second)).reason, 'run_metadata_mismatch');
  assert.equal((await publisher.record(secondMeta, next, second)).status, 'queued');
  assert.equal((await publisher.status()).queued, 2);
  assert.equal((await stat(join(directory, 'outbox.sqlite'))).mode & 0o777, 0o600);
});

test('cross-context retries and restarts preserve ordered events, redact secrets, validate dual-auth receipts and preserve legacy run IDs', async t => {
  const directory = await temporary(t);
  let tick = Date.now();
  const started = new Date(tick).toISOString();
  const run = tick.toString(36) + '-8w8bi6q';
  const first = answer(1);
  first.trace.fixture = { Authorization: 'Bearer ' + writer, apiKey: secretGroq, label: 'example ' + secret };
  const secondMessages = [message(1), { role: 'assistant', content: first.reply }, message(2)];
  const second = answer(2);
  // Queue with credentials configured for redaction, but a temporarily unavailable Site.
  const bodies = [];
  let malformed = true;
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://kit-professor-ai-review.legendimgod.chatgpt.site/api/rag-evaluation/live');
    assert.equal(options.headers.Authorization, 'Bearer ' + writer);
    assert.equal(options.headers['OAI-Sites-Authorization'], 'Bearer ' + secret);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['Content-Encoding'], 'gzip');
    const json = gunzipSync(options.body).toString('utf8');
    for (const key of [secret, writer, secretGroq]) assert.ok(!json.includes(key));
    const body = JSON.parse(json); bodies.push(body);
    return Response.json(malformed ? { ok: true, traceId: 'wrong' } : acknowledgement(body));
  };
  // Keep one credential map for redaction. The test clock and a failed receipt exercise real durable retries.
  const options = { catalog: benchmark, directory, getConfig: () => enabled, fetchImpl, clock: () => tick };
  const original = createReviewSync(options);
  await original.record(meta(run, 1, started), [message(1)], first);
  await original.record(meta(run, 2, started), secondMessages, second);
  await original.drain();
  assert.equal((await original.status()).queued, 2);
  assert.ok(bodies.every(b => b.ordinal === 1));
  await original.close();
  malformed = false; tick += 60000;
  const resumed = createReviewSync(options);
  t.after(() => resumed.close());
  await resumed.drain();
  const stats = await resumed.status();
  assert.equal(stats.queued, 0);
  assert.equal(stats.delivered, 2);
  assert.deepEqual(bodies.slice(-2).map(b => b.ordinal), [1, 2]);
  assert.deepEqual(Object.keys(bodies.at(-1)).sort(), ['benchmarkId', 'conversationId', 'historyMode', 'ordinal', 'runId', 'schemaVersion', 'startedAt', 'turn'].sort());
  assert.equal((await resumed.record(meta(run, 1, started), [message(1)], first)).status, 'synced');
});

test('a failed server trace can be published then superseded by a real successful retry; it does not confirm a fabricated answer', async t => {
  const directory = await temporary(t);
  let config = settings;
  const sent = [];
  const publisher = createReviewSync({ catalog: benchmark, directory, getConfig: () => config, fetchImpl: async (_url, options) => {
    const data = JSON.parse(gunzipSync(options.body).toString('utf8')); sent.push(data); return Response.json(acknowledgement(data));
  } });
  t.after(() => publisher.close());
  const run = randomUUID(), started = new Date().toISOString();
  const first = answer(1);
  const failure = { message: '모델 한도', trace: { ...first.trace, id: randomUUID(), status: 'failed' } };
  assert.equal((await publisher.record(meta(run, 1, started), [message(1)], undefined, failure)).status, 'queued');
  assert.equal((await publisher.record(meta(run, 2, started), [message(1), { role: 'assistant', content: '임의 답변' }, message(2)], answer(2))).reason, 'unconfirmed_history');
  assert.equal((await publisher.record(meta(run, 1, started), [message(1)], first)).status, 'queued');
  config = enabled; await publisher.drain();
  assert.deepEqual(sent.map(p => [p.ordinal, !!p.turn, !!p.failure]), [[1, false, true], [1, true, false]]);
  assert.equal(sent[0].failure.error, '모델 한도');
});

test('a previously delivered scripted room resumes from its old outbox schema and protected trace archive', async t => {
  const directory = await temporary(t);
  const config = { ...settings, genaiusTraceDir: join(directory, 'archive') };
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(join(directory, 'outbox.sqlite'));
  const run = randomUUID(), started = new Date().toISOString(), first = answer(1);
  try {
    old.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY,started_at TEXT NOT NULL,touched INTEGER NOT NULL);
      CREATE TABLE replies (run TEXT NOT NULL,conversation TEXT NOT NULL,ordinal INTEGER NOT NULL,
        hash TEXT NOT NULL,trace TEXT NOT NULL,PRIMARY KEY (run,conversation,ordinal));
      CREATE TABLE receipts (trace TEXT PRIMARY KEY,delivered INTEGER NOT NULL);`);
    old.prepare('INSERT INTO runs VALUES(?,?,?)').run(run, started, 0);
    old.prepare('INSERT INTO replies VALUES(?,?,?,?,?)').run(run, script.id, 1, createHash('sha256').update(first.reply).digest('hex'), first.trace.id);
    old.prepare('INSERT INTO receipts VALUES(?,?)').run(first.trace.id, 0);
  } finally { old.close(); }
  await archiveRun(config.genaiusTraceDir, first.trace);
  const publisher = createReviewSync({ catalog: benchmark, directory, getConfig: () => config });
  t.after(() => publisher.close());
  const replay = await publisher.begin(meta(run, 1, started), [message(1)]);
  assert.equal(replay.status, 'replay');
  assert.equal(replay.result.reviewSync.status, 'synced');
  assert.equal(replay.result.reply, first.reply);
  assert.equal(replay.result.trace.id, first.trace.id);
  await writeFile(join(config.genaiusTraceDir, first.trace.id + '.json'), JSON.stringify({ ...first.trace, id: randomUUID() }));
  assert.equal((await publisher.begin(meta(run, 1, started), [message(1)])).reason, 'completed_turn');
  const next = [message(1), { role: 'assistant', content: first.reply }, message(2)];
  assert.equal((await publisher.record(meta(run, 2, started), next, answer(2))).status, 'queued');
  const differentMode = { runId: run, startedAt: started, conversationId: run, mode: 'free',
    benchmarkId: 'free-genaius-v1', turnId: randomUUID(), ordinal: 1 };
  assert.equal((await publisher.begin(differentMode, [message(1)])).reason, 'run_metadata_mismatch');
});

test('a removed run is refused before generation and by the historical archive importer', async t => {
  const directory = await temporary(t);
  const publisher = createReviewSync({ catalog: benchmark, directory, getConfig: () => settings });
  t.after(() => publisher.close());
  await publisher.status();
  const { DatabaseSync } = await import('node:sqlite');
  const run = randomUUID(), started = new Date().toISOString();
  const db = new DatabaseSync(join(directory, 'outbox.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS removed_runs (fingerprint TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO removed_runs(fingerprint) VALUES(?)').run(createHash('sha256').update(run).digest('hex'));
  } finally { db.close(); }
  const first = meta(run, 1, started);
  assert.equal((await publisher.begin(first, [message(1)])).reason, 'removed_run');
  assert.equal((await publisher.record(first, [message(1)], answer(1))).reason, 'removed_run');
  assert.equal((await publisher.status()).queued, 0);
  assert.equal((await publisher.record(meta(randomUUID(), 1, started), [message(1)], answer(1))).status, 'queued');
});

test('the API accepts metadata only outside model context, publishes no ordinary chat, and sync errors preserve an otherwise successful reply', async t => {
  const run = randomUUID(), started = new Date().toISOString(), envelope = meta(run, 1, started);
  const ordinary = { professorId: 'ai-001', academicContext: { grade: '2', unitId: 'computing', programId: 'ai' },
    messages: [{ role: 'user', content: '선형대수 설명해 줘' }], evaluation: envelope };
  const prepared = prepareChat({ ...ordinary, pipeline: 'genaius' });
  assert.equal(prepared.evaluation, undefined);
  const providerBodies = [], calls = [];
  const publisher = createReviewSync({ catalog: benchmark, directory: await temporary(t), getConfig: () => settings });
  publisher.record = async (...args) => { calls.push(args); throw Error('disk full'); };
  const server = createApiServer({ getConfig: () => settings, reviewPublisher: publisher, retrieval: {
    loadIndex: async () => ({ passages: [], metadata: {} }), bm25: () => [],
  }, fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body); providerBodies.push(body);
    const call = providerBodies.length;
    const content = call === 1 ? '공부 설명' : JSON.stringify(call === 2 ? { queries: Array.from({ length: 10 }, (_, i) => '표현' + i) }
      : call === 3 ? { passage: '가상 검색 문단' } : { query: '의미 질의' });
    return Response.json({ model: 'unit-test-served', choices: [{ message: { content } }] });
  } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const post = body => fetch('http://127.0.0.1:' + server.address().port + '/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post({ ...ordinary, evaluation: undefined })).status, 200);
  assert.equal(calls.length, 0);
  const response = await post({ ...ordinary, pipeline: 'genaius', messages: [message(1)] });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.reviewSync.status, 'unavailable');
  assert.equal(data.trace.status, 'completed');
  assert.deepEqual(calls[0][0], envelope);
  for (const body of providerBodies) for (const id of Object.values(envelope)) assert.ok(!JSON.stringify(body).includes(id));
  assert.ok(!JSON.stringify(data.trace).includes(envelope.turnId));
});

test('local replay imports only the protected archive, validating actual prior prompts and outputs', async t => {
  const directory = await temporary(t);
  const config = { ...settings, genaiusTraceDir: join(directory, 'archive') };
  const publisher = createReviewSync({ catalog: benchmark, directory: join(directory, 'queue'), getConfig: () => config });
  t.after(() => publisher.close());
  const completed = [];
  const history = [];
  for (const n of [1, 2]) {
    const result = answer(n, [...history]);
    await archiveRun(config.genaiusTraceDir, result.trace);
    completed.push({ ...script.turns[n - 1], answer: result.reply, model: result.model, trace: result.trace,
      sources: [{ sensitive: 'client supplied fields must not enter the archive' }] });
    history.push(message(n), { role: 'assistant', content: result.reply });
  }
  const run = { schemaVersion: 1, runId: randomUUID(), startedAt: new Date().toISOString(), historyMode: 'actual-assistant',
    benchmarkId: benchmark.id, conversations: [{ id: script.id, turns: completed }] };
  assert.deepEqual((await importReviewedRun(run, config, publisher)).map(r => r.status), ['queued', 'queued']);
  const changed = structuredClone(run); changed.conversations[0].turns[0].answer = '사적인 내용';
  assert.equal((await importReviewedRun(changed, config, publisher))[0].reason, 'archive_answer_mismatch');
  const unverified = structuredClone(run); unverified.conversations[0].turns[0].trace.id = randomUUID();
  assert.equal((await importReviewedRun(unverified, config, publisher))[0].reason, 'server_archive_missing_or_mismatched');
});
