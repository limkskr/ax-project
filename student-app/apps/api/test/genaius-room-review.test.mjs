import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createReviewSync } from '../src/genaius/review-sync.mjs';
import { prompts } from '../src/genaius/prompts.mjs';
import { createApiServer } from '../src/server.mjs';

const catalog = JSON.parse(await readFile(new URL('../../mobile/src/evaluation/__fixtures__/catalog.json', import.meta.url), 'utf8'));
const script = catalog.conversations[0];
const settings = { apiKey: 'fixture-model-key', model: 'review-test', genaiusReviewToken: 'fixture-site-token',
  genaiusReviewWriteKey: 'fixture-site-writer', genaiusTimeoutMs: 4000 };
const profile = { professorId: 'ai-001', academicContext: { grade: '2', unitId: 'computing', programId: 'ai' } };
const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const room = () => ({ runId: randomUUID(), startedAt: new Date().toISOString() });
const free = (run, ordinal, turnId = randomUUID()) => ({ ...run, mode: 'free', benchmarkId: 'free-genaius-v1',
  conversationId: run.runId, turnId, ordinal });
const scripted = (run, n) => ({ ...run, benchmarkId: catalog.id, conversationId: script.id, turnId: script.turns[n - 1].id });

async function context(t) {
  const directory = await mkdtemp(join(tmpdir(), 'genaius-room-review-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sent = [], live = [], calls = [];
  const model = {};
  async function serve() {
    const publisher = createReviewSync({ catalog, directory, getConfig: () => settings, fetchImpl: async (_url, options) => {
      if (_url.endsWith('/progress')) {
        live.push(JSON.parse(options.body));
        return Response.json({ ok: true });
      }
      const body = JSON.parse(gunzipSync(options.body));
      sent.push(body);
      return Response.json({ ok: true, runId: body.runId, conversationId: body.conversationId,
        ordinal: body.ordinal, traceId: (body.turn ?? body.failure).trace.id });
    } });
    const server = createApiServer({ getConfig: () => settings, reviewPublisher: publisher,
      retrieval: { loadIndex: async () => ({ passages: [], metadata: {} }), bm25: () => [] },
      fetchImpl: async (_url, options) => {
        const { messages } = JSON.parse(options.body);
        const stage = Object.keys(prompts).find(key => messages[0].content.startsWith(prompts[key]));
        calls.push(stage);
        if (model.onCall) await model.onCall(stage);
        if (model.fail) return Response.json({ error: { message: 'Model unavailable' } }, { status: 503 });
        const json = stage === 'lexical' ? { queries: Array.from({ length: 10 }, (_, i) => '검색 문장 ' + i) }
          : stage === 'hyde' ? { passage: '검색 문단' } : { query: '검색 질의' };
        return Response.json({ model: 'review-test', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(json) } }] });
      } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
      await publisher.close();
    });
    async function post(messages, evaluation, pipeline = 'genaius') {
      const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/chat', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...profile, ...(pipeline && { pipeline }), evaluation, messages }) });
      return { status: r.status, data: await r.json() };
    }
    return { publisher, post };
  }
  return { sent, live, calls, model, serve, ...await serve() };
}

test('a question is discoverable in the private review feed before the first model reply for both room modes', async t => {
  const { post, live, model } = await context(t);
  for (const isFree of [true, false]) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    model.onCall = async stage => { if (stage === 'lexical') { entered.resolve(); await release.promise; } };
    const run = room();
    const request = isFree ? free(run,1) : scripted(run,1);
    const q = isFree ? '문의 user@example.test' : script.turns[0].question;
    const pending = post([user(q)], request);
    await entered.promise;
    try {
      for (let i = 0; i < 60 && !live.some(x => x.runId === run.runId); i++)
        await new Promise(resolve => setTimeout(resolve, 20));
      const packet = live.find(x => x.runId === run.runId);
      assert.equal(packet.mode, isFree ? 'free' : 'script');
      assert.equal(packet.question, isFree ? '문의 [이메일 제외]' : q);
      assert.equal(packet.progress.status, 'running');
      assert.equal(packet.progress.steps[0].status, 'running');
      assert.ok(!JSON.stringify(packet).includes(settings.apiKey));
      assert.equal(packet.ordinal,1);
    } finally { release.resolve(); }
    assert.equal((await pending).status,200);
  }
});

test('a supplied review identity and all scripted questions and replies are checked before any model work', async t => {
  const { post, calls } = await context(t);
  const run = room(), first = scripted(run, 1), second = scripted(run, 2);
  const firstQuestion = user(script.turns[0].question), secondQuestion = user(script.turns[1].question);
  for (const [messages, evaluation, pipeline] of [
    [[user('자유 질문')], first], [[user(' ' + firstQuestion.content)], first], [[firstQuestion], first, ''],
    [[firstQuestion], { ...first, ordinal: 1 }],
    [[user('질문')], { ...free(run, 1), conversationId: randomUUID() }],
    [[user('질문')], { ...free(run, 1), turnId: '../경로' }], [[user('질문')], { ...free(run, 1), ordinal: 0 }],
    [[firstQuestion, assistant('만든 답'), secondQuestion], second],
  ]) {
    assert.ok((await post(messages, evaluation, pipeline)).status >= 400);
    assert.equal(calls.length, 0);
  }
  const actual = await post([firstQuestion], first);
  assert.equal(actual.status, 200);
  assert.equal(actual.data.reviewSync.status, 'queued');
  const before = calls.length;
  assert.ok((await post([firstQuestion, assistant('만든 답'), secondQuestion], second)).status >= 400);
  assert.ok((await post([user('같은 실행을 자유 모드로 전환')], free(run, 1))).status >= 400);
  assert.equal(calls.length, before);
  assert.equal((await post([firstQuestion, assistant(actual.data.reply), secondQuestion], second)).status, 200);
});

test('free room publishes cleaned runtime questions and ordered turns beyond the eight-turn model window', async t => {
  const { post, sent, publisher, calls } = await context(t);
  const run = room();
  const legacy = [user('예전 질문'), assistant('연락처 010-1234-5678')];
  const history = [...legacy];
  const email = 'person@example.test', token = 'Bearer abcdefghijklmnopqrstuv';
  let firstId;
  for (let n = 1; n <= 10; n++) {
    const envelope = free(run, n);
    const question = user(n === 1 ? '연락 ' + email + ' ' + token + ' ' + settings.apiKey : '자유 질문 ' + n);
    const messages = [...history, question].slice(-15);
    if (n === 2 || n === 9) {
      const before = calls.length;
      const changed = structuredClone(messages);
      changed[0].content += ' 변조';
      assert.ok((await post(changed, envelope)).status >= 400);
      assert.equal(calls.length, before);
    }
    const result = await post(messages, envelope);
    assert.equal(result.status, 200);
    assert.equal(result.data.reviewSync.status, 'queued');
    assert.equal(result.data.trace.historyMessages, messages.length - 1);
    if (n === 1) firstId = envelope.turnId;
    if (n === 9) assert.equal(result.data.trace.turn, 8);
    history.push(question, assistant(result.data.reply));
  }
  await publisher.drain();
  assert.deepEqual(sent.map(row => row.ordinal), [1,2,3,4,5,6,7,8,9,10]);
  const first = sent[0];
  assert.deepEqual(Object.keys(first).sort(), ['schemaVersion','benchmarkId','mode','runId','startedAt','historyMode','conversationId','ordinal','turn'].sort());
  assert.equal(first.mode, 'free');
  assert.equal(first.conversationId, run.runId);
  assert.equal(first.turn.id, firstId);
  assert.equal(first.turn.question, '연락 [이메일 제외] Bearer [인증정보 제외] [인증정보 제외]');
  assert.equal(first.turn.trace.question, first.turn.question);
  assert.equal(first.turn.trace.historyMessages, 2);
  const wire = JSON.stringify(sent);
  for (const text of [email, token, settings.apiKey, settings.genaiusReviewToken, settings.genaiusReviewWriteKey,
    '010-1234-5678','academicContext','professorId']) assert.ok(!wire.includes(text), text);
});

test('failed turns are retried in place, independent rooms progress, and a lost successful reply can be fetched after delivery and restart', async t => {
  const { post, publisher, sent, calls, model, serve } = await context(t);
  const run = room(), other = room();
  const envelope = free(run, 1), messages = [user('교내 근로 모집')];
  model.fail = true;
  const failed = await post(messages, envelope);
  assert.ok(failed.status >= 400);
  assert.equal(failed.data.reviewSync.status, 'queued');
  model.fail = false;
  const before = calls.length;
  for (const [history, next] of [[messages, free(run, 1)], [[user('바뀐 질문')], envelope],
    [[...messages, assistant('임의 답'), user('다음 질문')], free(run, 2)]]) {
    assert.ok((await post(history, next)).status >= 400);
    assert.equal(calls.length, before);
  }
  assert.equal((await post(messages, free(other, 1))).status, 200);
  const completed = await post(messages, envelope);
  assert.equal(completed.status, 200);
  assert.equal(completed.data.reviewSync.status, 'queued');
  await publisher.drain();
  assert.deepEqual(sent.filter(e => e.runId === run.runId).map(e => Boolean(e.turn)), [false, true]);
  await publisher.close();
  const restarted = await serve();
  const after = calls.length;
  const replay = await restarted.post(messages, envelope);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.reviewSync.status, 'synced');
  assert.deepEqual(replay.data, { ...completed.data, reviewSync: { status: 'synced' } });
  assert.equal(calls.length, after);
  assert.equal((await restarted.publisher.status()).queued, 0);
});

test('concurrent requests for the same review slot issue one model run across API instances', async t => {
  const { post, model, calls, serve } = await context(t);
  const second = await serve();
  const run = room(), envelope = free(run, 1), messages = [user('공결 신청 기간')];
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  model.onCall = async stage => {
    if (stage === 'lexical') { model.onCall = undefined; started.resolve(); await resume.promise; }
  };
  const first = post(messages, envelope);
  await started.promise;
  try {
    const duplicate = await second.post(messages, envelope);
    assert.equal(duplicate.status, 429);
    assert.equal(calls.length, 1);
  } finally { resume.resolve(); }
  assert.equal((await first).status, 200);
});
