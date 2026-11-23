import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareChat } from '../src/chat.mjs';
import { createApiServer } from '../src/server.mjs';
import { runGenaius } from '../src/genaius/pipeline.mjs';
import { lexicalQueries } from '../src/genaius/evidence.mjs';
import { prompts, abstention } from '../src/genaius/prompts.mjs';
import { requestChatCompletion } from '../src/groq.mjs';

const key = 'private-test-groq-key';
const config = { apiKey: key, model: 'qwen/test', genaiusTimeoutMs: 4000 };
const single = [{ role: 'user', content: '신청 기간은 언제야?' }];
const base = { pipeline: 'genaius', professorId: 'ai-001', academicContext: { grade: '2', unitId: 'computing', programId: 'ai' } };
const queries = Array.from({ length: 10 }, (_, i) => '신청 기간 표현 ' + (i + 1));
const stages = ['lexical', 'hyde', 'semantic', 'bm25', 'union', 'dense1', 'dense2', 'rrf', 'judge', 'answer'];

test('live progress observes real parallel work, all judge batches and the same final trace without exposing content', async () => {
  const updates = [];
  const data = corpus();
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  const rank = data.retrieval.denseRank;
  let enteredLanes = 0;
  data.retrieval.denseRank = async (...args) => {
    args[4].onPhase?.('encoder_queue');
    if (args[1] === 1) args[4].onPhase?.('encoding');
    if (++enteredLanes === 2) entered.resolve();
    await release.promise;
    args[4].onPhase?.('scoring');
    return rank(...args);
  };
  const task = runGenaius(config, single, { ...data, ...provider(), onProgress: s => updates.push(s) });
  await entered.promise;
  try {
    assert.ok(updates.length);
    const current = updates.at(-1);
    assert.deepEqual(current.steps.filter(s => s.status === 'running').map(s => s.id), ['dense1', 'dense2']);
    assert.deepEqual(current.steps.filter(s => s.status === 'running').map(s => s.phase), ['encoding', 'encoder_queue']);
    assert.equal(current.steps.find(s => s.id === 'lexical').status,'completed');
    assert.equal(current.steps.find(s => s.id === 'judge').status,'pending');
  } finally { release.resolve(); }
  const { trace } = await task;
  const completed = updates.at(-1);
  assert.equal(completed.traceId,trace.id);
  assert.equal(completed.status,'completed');
  assert.deepEqual(completed.steps.map(s => s.elapsedMs), trace.steps.map(s => s.elapsedMs));
  assert.ok(updates.every((s,i) => i === 0 || s.revision === updates[i-1].revision + 1));
  assert.ok(updates.some(s => s.steps.every(step => step.status === 'pending')));
  assert.ok(updates.some(s => s.steps.some(step => step.id === 'judge' && step.batch === 5 && step.batches === 5)));
  assert.doesNotMatch(JSON.stringify(updates), /private-test-groq-key|신청 기간은|sourceCells|temperature|passage_id|requestSent/u);
});

test('polling shows an in-flight HTTP request before its reply, with isolation and CORS for the capability', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const api = provider({ lexical: async () => { entered.resolve(); await release.promise; return { queries }; } });
  const { url } = await serve(t, { ...api, ...corpus() });
  const ticket = async () => (await (await fetch(url+'/api/genaius/progress',{method:'POST'})).json()).token;
  const first = await ticket(), other = await ticket();
  assert.match(first,/^[A-Za-z0-9_-]{43}$/);
  const options = await fetch(url+'/api/chat',{method:'OPTIONS',headers:{Origin:'http://localhost:8081'}});
  assert.match(options.headers.get('access-control-allow-headers'),/x-genaius-progress/i);
  const read = token => fetch(url+'/api/genaius/progress', { headers:{ 'X-GenAIus-Progress':token } });
  assert.equal((await read('wrong')).status,404);
  const result = fetch(url+'/api/chat', { method:'POST',headers:{'Content-Type':'application/json','X-GenAIus-Progress':first},
    body:JSON.stringify({...base,messages:single}) });
  await entered.promise;
  try {
    const live = await (await read(first)).json();
    assert.equal(live.progress.steps[0].status,'running');
    assert.equal((await (await read(other)).json()).progress,null);
    assert.equal((await read(first)).headers.get('cache-control'),'no-store');
  } finally { release.resolve(); }
  const final = await (await result).json();
  const stored = (await (await read(first)).json()).progress;
  assert.equal(stored.traceId,final.trace.id);
  assert.equal(stored.status,'completed');
});

test('BM25 passes ten distinct model queries in their original order and reports missing queries for repair', () => {
  const proposed = [queries[0], queries[0].replace(' ', '  '), ...queries.slice(1), '추가 표현'];
  assert.deepEqual(lexicalQueries({ queries: proposed }), queries);
  assert.deepEqual(lexicalQueries({ queries: queries.slice(8) }, queries.slice(0, 8)), queries);
  assert.throws(() => lexicalQueries({ queries: [queries[0], queries[0]] }), /유효한 검색어가 1개.*9개/u);
});
const history = turns => Array.from({ length: turns * 2 - 1 }, (_, i) =>
  ({ role: i % 2 ? 'assistant' : 'user', content: i === 0 ? '공결 신청이 궁금해요.' : i + '번째 발화' }));

function corpus() {
  const passages = Array.from({ length: 27 }, (_, i) => ({
    id: 'd' + String(i + 1).padStart(2, '0'), articleId: '123', partId: 'part-4', blockId: 'b' + i, blockIds: ['b' + i],
    title: '공결 신청 공지', location: '안내문.pdf · ' + (i + 1) + '쪽', fileName: '안내문.pdf',
    text: `정상 접수 기간은 12월 ${i + 1}일까지입니다.`, url: 'https://www.kumoh.ac.kr/file/notice.pdf',
    articleUrl: 'https://www.kumoh.ac.kr/notice/123', originalSha256: 'e'.repeat(64),
    sourceCells: [{ blockId: 'b' + i, row: i, column: 0, cellAddress: 'A' + (i + 1) }],
    fetchedAt: '2026-11-21T08:00:00Z', publishedAt: '2026-10-01',
  }));
  const index = { passages, corpusCount: passages.length, sourceRevision: 'version-for-test',
    attachments: new Map([['123', [{ fileName: '안내문.pdf', url: passages[0].url }]]]),
    metadata: { bm25: { k1: 1.2, b: 0.75 }, models: [1, 2].map(lane => ({ lane, id: 'embedding-' + lane, revision: 'v1' })) } };
  const calls = { sparse: [], dense: [] };
  const retrieval = {
    loadIndex: async () => index,
    bm25(_index, expressions, limit) {
      calls.sparse.push({ expressions, limit });
      return (expressions.length === 10 ? passages.slice(0, 18) : passages.slice(10))
        .map((doc, i) => ({ id: doc.id, score: 30 - i }));
    },
    async denseRank(_index, lane, query, ids, { signal }) {
      signal.throwIfAborted();
      calls.dense.push({ lane, query, ids });
      const ranked = lane === 1 ? [...ids] : [...ids.slice(2), ...ids.slice(0, 2)];
      return ranked.map((id, i) => ({ id, score: 1 - i / 35 }));
    },
    getPassage: (_index, id) => passages.find(p => p.id === id),
  };
  return { retrieval, calls };
}

function provider(overrides = {}) {
  const calls = [];
  const replies = {
    lexical: () => ({ queries }), hyde: () => ({ passage: '공결 신청에 관한 가상 검색 문단' }), semantic: () => ({ query: '공결 신청 기간은 언제인가?' }),
    judge: ({ passages }) => ({ judgments: passages.map((p, i) => ({ ref: p.ref, score: 2 - (i % 3), confidence: 0.99 - i / 10, reason: '본문에서 신청 기간을 다룹니다.' })) }),
    answer: ({ passages: [first] }) => ({ abstain: false, claims: [{ text: first.text, citations: [{ ref: first.ref, quote: first.text }] }] }),
    ...overrides,
  };
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    const [system, message] = body.messages;
    const stage = Object.keys(prompts).find(id => system.content.startsWith(prompts[id]));
    assert.ok(stage);
    const input = JSON.parse(message.content);
    calls.push({ stage, input, url, body, options });
    const value = await replies[stage](input, calls);
    if (value instanceof Response) return value;
    return Response.json({ model: body.model + '-served', choices: [{ finish_reason: 'stop',
      message: { content: JSON.stringify(value), reasoning: 'private provider reasoning' } }],
      usage: { prompt_tokens: 10, completion_tokens: 11, total_tokens: 21 } });
  };
  return { calls, fetchImpl };
}

async function serve(t, { retrieval, fetchImpl, settings = config, checkGenaiusIndex }) {
  const server = createApiServer({ getConfig: () => settings, retrieval, fetchImpl, checkGenaiusIndex });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = (messages = single) => fetch(url + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...base, messages }) });
  return { post, url };
}

test('all eight turns traverse the actual HTTP route, both sparse/dense lanes, top 20 judge and top 10 generation', async t => {
  const data = corpus();
  const api = provider();
  const { post } = await serve(t, { ...api, ...data });
  const messages = history(8);
  const result = await post(messages);
  assert.equal(result.status, 200);
  const { reply, model, search, sources, trace } = await result.json();
  assert.equal(model, 'qwen/test-served');
  assert.equal(search.status, 'grounded');
  assert.match(reply, /\[1\]$/);
  assert.equal(sources[0].quotes[0], trace.passages[sources[0].id].text);
  assert.ok(sources[0].location.includes('쪽'));
  assert.deepEqual(sources[0].sourceCells, trace.passages[sources[0].id].sourceCells);
  assert.ok(sources[0].sourceCells.length);
  assert.equal(sources[0].originalSha256, 'e'.repeat(64));
  assert.equal(sources[0].articleUrl, 'https://www.kumoh.ac.kr/notice/123');
  assert.deepEqual(sources[0].attachments, [{ fileName: '안내문.pdf', url: 'https://www.kumoh.ac.kr/file/notice.pdf' }]);
  assert.equal(trace.turn, 8);
  assert.equal(trace.historyMessages, 14);
  assert.equal(trace.status, 'completed');
  assert.deepEqual(trace.steps.map(s => s.id), stages);
  assert.ok(trace.steps.every(s => s.status === 'completed' && s.elapsedMs >= 0 && s.startedAt && s.finishedAt));
  const step = id => trace.steps.find(s => s.id === id);
  assert.deepEqual(data.calls.sparse.map(c => [c.expressions.length, c.limit]), [[10, 2000], [1, 2000]]);
  assert.deepEqual(data.calls.sparse[0].expressions, queries);
  assert.deepEqual(data.calls.sparse[1].expressions, [step('hyde').output.passage]);
  assert.equal(step('union').output.count, 27);
  assert.equal(step('union').output.overlap, 8);
  assert.equal(step('union').output.hydeOnlyIds.length, 9);
  assert.equal(data.calls.dense.length, 2);
  assert.ok(data.calls.dense.every(c => c.ids.length === 27 && c.query === step('semantic').output.query));
  const ranking = step('rrf').output.ranking;
  assert.equal(step('rrf').output.selected.length, 20);
  assert.equal(step('rrf').output.firstExcluded.rank, 21);
  assert.ok(ranking.every(row => row.score === 1 / (60 + row.rank1) + 1 / (60 + row.rank2)));
  assert.equal(step('judge').output.judgments.length, 20);
  assert.deepEqual(step('judge').input.batches.map(b => b.passages.length), [4, 4, 4, 4, 4]);
  assert.equal(step('judge').output.selected.length, 10);
  assert.ok(step('judge').output.selected.every(r => r.score > 0));
  assert.equal(step('answer').input.passages.length, 10);
  for (const call of api.calls) {
    assert.deepEqual(call.input.history, messages.slice(0, -1));
    assert.equal(call.input.question, messages.at(-1).content);
    assert.equal(call.body.messages[0].content, step(call.stage).prompt);
    assert.deepEqual(call.body.response_format, { type: 'json_object' });
    assert.equal(call.body.max_completion_tokens, step(call.stage).settings.maxCompletionTokens);
  }
  assert.equal(step('judge').calls[0].usage.total_tokens, 21);
  assert.ok(!JSON.stringify(trace).includes(key));
  assert.ok(!JSON.stringify(trace).includes('private provider reasoning'));
});

test('GenAIus rejects broken or oversized histories before any rewrite; 15 valid messages stay intact', () => {
  for (const messages of [history(9), [single[0], single[0]], [{ role: 'assistant', content: '이전' }, ...single],
    [...history(3).slice(0, 2), { role: 'user', content: '말'.repeat(2001) }, ...history(3).slice(3)]])
    assert.throws(() => prepareChat({ ...base, messages }), { status: 400 });
  const input = history(8).map(m => ({ ...m, content: m.content + '글'.repeat(600) }));
  assert.deepEqual(prepareChat({ ...base, messages: input }).messages, input);
  assert.throws(() => prepareChat({ ...base, pipeline: 'unknown', messages: single }), { status: 400 });
});

test('no lexical matches and all-irrelevant judgments abstain without a generation call', async () => {
  for (const empty of [true, false]) {
    const { retrieval } = corpus();
    if (empty) retrieval.bm25 = () => [];
    const api = provider({ judge: ({ passages }) => ({ judgments: passages.map(p => ({ ref: p.ref, score: 0, confidence: 0.9, reason: '다른 제도입니다.' })) }) });
    const result = await runGenaius(config, single, { retrieval, ...api });
    assert.equal(result.reply, abstention);
    assert.deepEqual(result.sources, []);
    assert.equal(result.trace.status, 'completed');
    assert.equal(result.model, 'genaius-evidence-policy');
    assert.equal(result.trace.steps.at(-1).output.reason, empty ? 'no_lexical_candidates' : 'no_relevant_evidence');
    assert.ok(api.calls.every(c => c.stage !== 'answer'));
    assert.equal(result.trace.steps.find(s => s.id === 'judge').status, empty ? 'skipped' : 'completed');
    if (empty) assert.equal(result.trace.steps.find(s => s.id === 'dense1').elapsedMs, null);
  }
});

test('a generator may abstain with relevant but insufficient evidence', async () => {
  const result = await runGenaius(config, single, { ...corpus(), ...provider({ answer: () => ({ abstain: true, claims: [] }) }) });
  assert.equal(result.search.status, 'not_found');
  assert.equal(result.model, 'qwen/test-served');
  assert.equal(result.trace.steps.at(-1).output.reason, 'insufficient_evidence');
});

test('missing, duplicate and invalid judgments fail closed with the actual failed and skipped stages', async () => {
  for (const errorKind of ['missing', 'duplicate', 'confidence', 'score']) {
    const api = provider({ judge: ({ passages }) => {
      const values = passages.map(p => ({ ref: p.ref, score: 2, confidence: 0.8, reason: '근거' }));
      if (errorKind === 'missing') values.pop();
      if (errorKind === 'duplicate') values[0].ref = values[1].ref;
      if (errorKind === 'confidence') values[0].confidence = 1.1;
      if (errorKind === 'score') values[0].score = 3;
      return { judgments: values };
    } });
    await assert.rejects(runGenaius(config, single, { ...corpus(), ...api }), e => {
      assert.equal(e.code, 'GENAIUS_MODEL_FORMAT');
      assert.equal(e.trace.status, 'failed');
      const step = e.trace.steps.find(s => s.id === 'judge');
      assert.equal(step.status, 'failed');
      assert.equal(step.calls.length, 2);
      assert.ok(step.calls[1].extraInstruction);
      assert.equal(e.trace.steps.at(-1).status, 'skipped');
      return true;
    });
  }
});

test('unselected citations and fabricated quotes cannot leave the server as a grounded answer', async () => {
  for (const bad of ['id', 'quote']) {
    const api = provider({ answer: ({ passages: [p] }) => ({ abstain: false, claims: [{ text: '답변', citations: [
      { ref: bad === 'id' ? 'P999' : p.ref, quote: bad === 'quote' ? '없는 문장입니다' : p.text },
    ] }] }) });
    await assert.rejects(runGenaius(config, single, { ...corpus(), ...api }), e => {
      assert.equal(e.code, 'GENAIUS_CITATION');
      assert.equal(e.trace.steps.at(-1).status, 'failed');
      return true;
    });
  }
});

test('retrieval failures and incomplete dense lists report a failed stage without invented scores', async () => {
  for (const failure of ['index', 'dense']) {
    const { retrieval } = corpus();
    if (failure === 'index') retrieval.loadIndex = async () => { throw Error('sensitive/private/path'); };
    else retrieval.denseRank = async () => [];
    await assert.rejects(runGenaius(config, single, { retrieval, ...provider() }), e => {
      assert.equal(e.trace.steps.find(s => s.id === (failure === 'index' ? 'bm25' : 'dense1')).status, 'failed');
      assert.equal(e.trace.steps.find(s => s.id === 'rrf').status, 'skipped');
      assert.ok(!JSON.stringify(e.trace).includes('sensitive/private/path'));
      return true;
    });
  }
});

test('provider failures retain verified quota diagnostics and sanitized private trace; loopback-only retrieval reads the same UUID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-genaius-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = provider({ lexical: () => Response.json({ error: { message:
    'Rate limit (TPD): Limit 100, Used 99, Requested 4. Please try again in 3m0s. ' + key } },
    { status: 429, headers: { 'x-ratelimit-remaining-tokens': '1' } }) });
  const { url, post } = await serve(t, { ...api, ...corpus(), settings: { ...config, genaiusTraceDir: dir } });
  const response = await post([{ role: 'user', content: '제 이름은 홍길동입니다. 학번은 20261234, user@example.com ' + key }]);
  const { error, trace } = await response.json();
  assert.equal(response.status, 429);
  assert.equal(error.quota, 'TPD');
  assert.deepEqual(error.quotaCounts, { limit: 100, used: 99, requested: 4 });
  assert.equal(error.retryAfterMs, 180000);
  assert.equal(trace.archive.status, 'saved');
  assert.equal(trace.steps[0].status, 'failed');
  assert.ok(trace.steps.slice(1).every(s => s.status === 'skipped' && s.elapsedMs === null));
  const filename = join(dir, trace.id + '.json');
  const saved = await readFile(filename, 'utf8');
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  for (const privateText of [key, '홍길동', '20261234', 'user@example.com']) assert.ok(!saved.includes(privateText));
  assert.equal(trace.privateFieldsRedacted, true);
  const path = url + '/api/genaius/traces/' + trace.id;
  assert.deepEqual(await (await fetch(path)).json(), trace);
  assert.equal((await fetch(path, { headers: { Origin: 'http://localhost:8081' } })).status, 404);
});

test('explicit local configuration runs the requested server model privately', async () => {
  const api = provider();
  const result = await runGenaius({ ...config, genaiusProvider: 'local', genaiusLocalBaseUrl: 'http://127.0.0.1:8008/v1',
    genaiusLocalModel: 'test-local' }, single, { ...api, ...corpus() });
  assert.equal(result.model, 'test-local-served');
  for (const call of api.calls) {
    assert.equal(call.url, 'http://127.0.0.1:8008/v1/chat/completions');
    assert.equal(call.options.headers.Authorization, undefined);
    assert.equal(call.body.model, 'test-local');
  }
  assert.deepEqual(result.trace.steps[0].settings.provider, 'local');
});

const remoteConfig = { ...config, genaiusProvider: 'openai-compatible', genaiusRemoteBaseUrl: 'https://team.example/v1/',
  genaiusRemoteModel: 'team/model', genaiusRemoteApiKey: 'team-private-token' };

test('remote GenAIus uses its own server, optional credential and model through every HTTP pipeline stage', async t => {
  for (const requireToken of [true, false]) {
    const settings = requireToken ? remoteConfig : { ...remoteConfig, apiKey: '', genaiusRemoteApiKey: '',
      genaiusRemoteTokenField: 'max_completion_tokens', genaiusRemoteResponseFormat: 'prompt' };
    const api = provider();
    const { post, url } = await serve(t, { ...api, ...corpus(), settings, checkGenaiusIndex: async () => ({ ready: true }) });
    const health = await (await fetch(url + '/api/health')).json();
    assert.equal(health.configured, requireToken);
    assert.equal(health.pipelines.genaius.configured, true);
    assert.equal(health.pipelines.genaius.provider, 'openai-compatible');
    assert.equal(health.pipelines.genaius.model, 'team/model');
    assert.doesNotMatch(JSON.stringify(health), /team-private-token|team\.example/);
    const question = requireToken ? single[0].content + ' ' + remoteConfig.genaiusRemoteApiKey + ' ' + key : single[0].content;
    const response = await post([{ role: 'user', content: question }]);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.model, 'team/model-served');
    assert.equal(result.search.status, 'grounded');
    assert.equal(result.trace.steps.every(step => step.status === 'completed'), true);
    assert.deepEqual(api.calls.map(call => call.stage), ['lexical', 'hyde', 'semantic', ...Array(5).fill('judge'), 'answer']);
    for (const { url: endpoint, options, body, stage } of api.calls) {
      assert.equal(endpoint, 'https://team.example/v1/chat/completions');
      assert.equal(options.headers.Authorization, requireToken ? 'Bearer ' + settings.genaiusRemoteApiKey : undefined);
      assert.equal(options.redirect, 'error');
      assert.equal(body.model, 'team/model');
      assert.equal(body.reasoning_effort, undefined);
      const step = result.trace.steps.find(row => row.id === stage);
      const field = requireToken ? 'max_tokens' : 'max_completion_tokens';
      assert.equal(body[field], step.settings.maxCompletionTokens);
      assert.equal(body[requireToken ? 'max_completion_tokens' : 'max_tokens'], undefined);
      assert.deepEqual(body.response_format, requireToken ? { type: 'json_object' } : undefined);
      assert.equal(step.settings.provider, 'openai-compatible');
      assert.equal(step.settings.tokenField, field);
      assert.equal(step.settings.requestedModel, 'team/model');
      assert.ok(step.calls.every(call => call.model === 'team/model-served'));
      assert.doesNotMatch(options.body, /private-test-groq-key|team-private-token/);
    }
    assert.doesNotMatch(JSON.stringify(result), /private-test-groq-key|team-private-token|team\.example/);
  }
});

test('invalid or insecure remote settings fail before dispatch and health reports them as unconfigured', async t => {
  const settings = { ...remoteConfig };
  const { post, url } = await serve(t, { settings, fetchImpl: () => assert.fail('invalid configuration made an outbound request'),
    checkGenaiusIndex: async () => ({ ready: true }) });
  for (const invalid of [
    { genaiusProvider: 'unsupported' }, { genaiusRemoteBaseUrl: '' }, { genaiusRemoteModel: '' },
    { genaiusRemoteBaseUrl: 'http://team.example/v1' }, { genaiusRemoteBaseUrl: 'https://user:password@team.example/v1' },
    { genaiusRemoteBaseUrl: 'https://team.example/v1?key=private' }, { genaiusRemoteBaseUrl: 'https://team.example/v1#private' },
    { genaiusRemoteTokenField: 'undefined-field' }, { genaiusRemoteResponseFormat: 'invalid-format' },
  ]) {
    Object.assign(settings, remoteConfig, { genaiusRemoteTokenField: 'max_tokens', genaiusRemoteResponseFormat: 'json_object' }, invalid);
    const health = await (await fetch(url + '/api/health')).json();
    assert.equal(health.pipelines.genaius.modelConfigured, false);
    const response = await post();
    assert.equal(response.status, 503);
    const result = await response.json();
    assert.equal(result.error.code, 'NOT_CONFIGURED');
    assert.equal(result.trace.steps[0].calls[0].requestSent, false);
  }
  for (const field of ['provider', 'model', 'baseUrl', 'apiKey']) {
    assert.throws(() => prepareChat({ ...base, messages: single, [field]: 'client-selected' }), { status: 400 });
  }
});

test('ordinary Groq requests and remote error diagnostics keep credentials isolated', async () => {
  const remoteKey = remoteConfig.genaiusRemoteApiKey;
  await requestChatCompletion(remoteConfig, [], async (url, { headers }) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(headers.Authorization, 'Bearer ' + key);
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  for (const status of [200, 401, 429]) {
    const fetchImpl = () => Response.json({ model: remoteKey, choices: [{ message: { content: remoteKey } }],
      error: { message: 'Rate limit (TPD). ' + remoteKey } }, { status, headers: { 'x-ratelimit-remaining-tokens': remoteKey } });
    await assert.rejects(runGenaius(remoteConfig, single, { fetchImpl }), error => {
      assert.equal(error.code, status === 200 ? 'PROVIDER_ERROR' : status === 401 ? 'AUTH_ERROR' : 'RATE_LIMIT');
      assert.ok(!JSON.stringify(error.trace).includes(remoteKey));
      return true;
    });
  }
});

test('a repaired answer uses the requested model when the successful response omits a public model ID', async () => {
  let attempt = 0;
  const api = provider({ answer: () => {
    const first = ++attempt === 1;
    return Response.json({ model: first ? 'first-serving-model' : remoteConfig.genaiusRemoteApiKey, choices: [{
      message: { content: first ? '{}' : '{"abstain":true,"claims":[]}' }, finish_reason: 'stop',
    }] });
  } });
  const result = await runGenaius(remoteConfig, single, { ...api, ...corpus() });
  const step = result.trace.steps.at(-1);
  assert.equal(step.calls[0].model, 'first-serving-model');
  assert.equal(step.calls[1].model, undefined);
  assert.equal(step.model, undefined);
  assert.equal(result.model, remoteConfig.genaiusRemoteModel);
  assert.ok(!JSON.stringify(result).includes(remoteConfig.genaiusRemoteApiKey));
});

test('experimental health reports index readiness separately from the ordinary chat configuration', async t => {
  let index = { ready: true, generation: 'f'.repeat(64), corpusCount: 790 };
  const { url } = await serve(t, { fetchImpl: () => assert.fail('health must not call the model'), checkGenaiusIndex: async () => index });
  const first = await (await fetch(url + '/api/health')).json();
  assert.equal(first.knowledgeConnected, false);
  assert.equal(first.configured, true);
  assert.equal(first.pipelines.genaius.knowledgeConnected, true);
  assert.deepEqual(first.pipelines.genaius.index, index);
  index = { ready: false };
  const second = await (await fetch(url + '/api/health')).json();
  assert.equal(second.configured, true);
  assert.equal(second.pipelines.genaius.configured, false);
  assert.equal(second.pipelines.genaius.modelConfigured, true);
  assert.equal(second.pipelines.genaius.indexReady, false);
});

test('diagnostics distinguish validation before outbound requests, rate-limit waits, and successful schema repair', async () => {
  const data = corpus();
  await assert.rejects(runGenaius({ ...config, apiKey: '' }, single, { ...data, fetchImpl: () => assert.fail('no configured provider key') }), e => {
    assert.equal(e.code, 'NOT_CONFIGURED');
    assert.equal(e.trace.steps[0].calls[0].requestSent, false);
    return true;
  });
  let attempts = 0;
  const api = provider({ lexical: () => {
    attempts++;
    if (attempts === 1) return Response.json({ error: { message: 'Rate limit (TPM). Please try again in 0.001s.' } }, { status: 429 });
    if (attempts === 2) return { queries: ['too few'] };
    return { queries };
  } });
  const progress = [];
  const { trace } = await runGenaius(config, single, { ...api, ...data, onProgress: s => progress.push(s) });
  const lexical = progress.map(s => s.steps[0]);
  assert.ok(lexical.some(s => s.phase === 'rate_limit' && s.attempt === 1 && Number.isFinite(Date.parse(s.retryAt))));
  assert.ok(lexical.some(s => s.phase === 'repair' && s.attempt === 3 && !s.retryAt));
  const calls = trace.steps[0].calls;
  assert.deepEqual(calls.map(c => c.status), ['failed', 'failed', 'completed']);
  assert.ok(calls.every(c => c.requestSent));
  assert.ok(calls[0].waitMs >= 1);
  assert.equal(calls[1].extraInstruction, undefined);
  assert.ok(calls[2].extraInstruction);
  assert.deepEqual(calls[2].repairInput, { existingQueries: ['too few'], additionalQueriesNeeded: 9 });
});

test('a client disconnect is distinct from the pipeline deadline', async () => {
  for (const disconnect of [false, true]) {
    const client = new AbortController();
    const timer = setTimeout(() => client.abort(), disconnect ? 10 : 400);
    const fetchImpl = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const progress = [];
    try {
      await assert.rejects(runGenaius({ ...config, genaiusTimeoutMs: disconnect ? 300 : 10 }, single, {
        ...corpus(), fetchImpl, signal: client.signal, onProgress: s => progress.push(s),
      }), e => {
        assert.equal(e.code, disconnect ? 'CANCELLED' : 'TIMEOUT');
        assert.equal(e.trace.steps[0].error.code, e.code);
        assert.equal(progress.at(-1).status, 'failed');
        assert.deepEqual(progress.at(-1).steps.map(s => s.status), ['failed', ...Array(9).fill('skipped')]);
        return true;
      });
    } finally { clearTimeout(timer); }
  }
});

test('resumes the same judge batch after several explicit short quota waits', async () => {
  const normal = provider().fetchImpl;
  let waits = 0;
  const fetchImpl = (url, options) => {
    const { messages } = JSON.parse(options.body);
    if (messages[0].content.startsWith(prompts.judge) && waits < 4) {
      waits++;
      return Response.json({ error: { message: 'Rate limit (OTPM). Please try again in 0.001s.' } }, { status: 429 });
    }
    return normal(url, options);
  };
  const { trace } = await runGenaius({ ...config, genaiusTimeoutMs: 7500 }, single, { ...corpus(), fetchImpl });
  assert.equal(trace.status, 'completed');
  const calls = trace.steps.find(step => step.id === 'judge').calls;
  assert.deepEqual(calls.slice(0, 4).map(call => [call.batch, call.error.quota]), Array(4).fill([1, 'OTPM']));
  assert.equal(calls[4].batch, 1);
  assert.equal(calls[4].status, 'completed');
});
