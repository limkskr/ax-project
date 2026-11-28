import { describe, expect, it, vi } from 'vitest';
import { createConversation, emptySession, freeBenchmarkId } from '../domain/rooms';
import type { SessionData, StudentProfile } from '../domain/types';
import { ChatError, type ChatRequest, type ChatTransport } from '../domain/chat';
import type { ProgressEvent, ProgressSnapshot } from '../domain/progress';
import type { Trace } from '../evaluation/types';
import questions from '../evaluation/__fixtures__/catalog.json';
import { createSessionStore } from './session-store';

vi.mock('../evaluation/catalog', async () => import('../evaluation/__fixtures__/catalog.json'));

const profile: StudentProfile = { name: '개인 이름', studentNumber: '20269999', grade: '2', unitId: 'computing', programId: 'ai' };
const saved = createConversation({ ...emptySession('student'), profile }, 'ai-001');
const roomId = saved.lastRoomId!;
function trace(question: string, status: Trace['status'] = 'completed'): Trace {
  return { id: crypto.randomUUID(), pipeline: 'genaius', question, status, elapsedMs: 10,
    steps: [{ id: 'stage', status, elapsedMs: 10, output: 'large-trace-output' }] };
}
async function setup(transport: ChatTransport, raw = JSON.stringify(saved), saveTrace?: (trace: Trace) => Promise<void>) {
  const writes: SessionData[] = [];
  const store = createSessionStore({ read: async () => raw, write: async session => { writes.push(session); } }, transport, saveTrace);
  await store.getState().hydrate();
  return { store, writes };
}

describe('professor-specific chat', () => {
  it('keeps live steps with the pending question in each free or scripted room and ignores an old retry attempt', async () => {
    const attempts: {
      report: (event: ProgressEvent) => void; finish: () => void; fail: () => void;
    }[] = [];
    const { store, writes } = await setup((req, report) => new Promise((resolve, reject) => {
      const question = req.messages.at(-1)!.content;
      attempts.push({
        report: event => report?.(event),
        finish: () => resolve({ reply: '답변', model: 'test', trace: {
          ...trace(question), steps: [{ id: 'answer', status: 'completed', elapsedMs: 20, output: 'private-output' }],
        } }),
        fail: () => reject(new ChatError('서버 연결이 끊겼어요.')),
      });
    }));
    const script = questions.conversations[0];
    const scripted = (await store.getState().createRoom('ai-001', script.id))!;
    const freeAnswer = store.getState().sendMessage(roomId, '자유 질문');
    const questionId = store.getState().session.conversations.find(r => r.id === roomId)!.messages[0].id;
    expect(store.getState().progressByRoom?.[roomId]).toMatchObject({ messageId: questionId, connection: 'submitting' });
    const scriptedAnswer = store.getState().sendMessage(scripted, script.turns[0].question);
    await vi.waitFor(() => expect(attempts).toHaveLength(2));
    const now = '2026-11-23T00:00:00.000Z';
    const snapshot: ProgressSnapshot = { traceId: 'free-trace', revision: 7, status: 'running',
      startedAt: now, updatedAt: now, elapsedMs: 1100,
      steps: [{ id: 'dense1', status: 'running', elapsedMs: null }, { id: 'dense2', status: 'running', elapsedMs: null }] };
    const writeCount = writes.length;
    attempts[0].report({ type: 'snapshot', snapshot });
    attempts[1].report({ type: 'snapshot', snapshot: { ...snapshot, traceId: 'scripted-trace',
      steps: [{ id: 'lexical', status: 'running', elapsedMs: null }] } });
    attempts[0].report({ type: 'snapshot', snapshot: { ...snapshot, revision: 5, steps: [] } });
    attempts[0].report({ type: 'snapshot', snapshot: { ...snapshot, traceId: 'wrong-trace', revision: 8 } });
    expect(store.getState().progressByRoom[roomId]?.timeline?.steps.map(s => s.id)).toEqual(['dense1', 'dense2']);
    expect(store.getState().progressByRoom[scripted]?.timeline?.traceId).toBe('scripted-trace');
    expect(writes).toHaveLength(writeCount);
    await store.getState().selectRoom(roomId);
    attempts[0].report({ type: 'reconnecting' });
    expect(store.getState().progressByRoom[roomId]).toMatchObject({ connection: 'reconnecting', timeline: { traceId: 'free-trace' } });
    attempts[0].report({ type: 'snapshot', snapshot });
    expect(store.getState().progressByRoom[roomId]?.connection).toBe('live');
    attempts[0].fail();
    await freeAnswer;
    const retry = store.getState().retryMessage(roomId);
    await vi.waitFor(() => expect(attempts).toHaveLength(3));
    attempts[0].report({ type: 'snapshot', snapshot });
    expect(store.getState().progressByRoom[roomId]).toMatchObject({ messageId: questionId, connection: 'submitting' });
    expect(store.getState().progressByRoom[roomId]?.timeline).toBeUndefined();
    attempts[1].finish();
    attempts[2].finish();
    await Promise.all([scriptedAnswer, retry]);
    attempts[2].report({ type: 'snapshot', snapshot });
    expect(store.getState().progressByRoom[roomId]).toMatchObject({ connection: 'settled',
      timeline: { status: 'completed', steps: [{ id: 'answer', status: 'completed', elapsedMs: 20 }] } });
    expect(JSON.stringify(store.getState().progressByRoom)).not.toContain('private-output');
    expect(JSON.stringify(writes)).not.toContain('free-trace');
    expect(store.getState().session.conversations.map(r => r.messages.map(m => m.status))).toEqual([
      ['complete', 'complete'], ['complete', 'complete'],
    ]);
  });
  it('restores only final stage outcomes on the original turn after a later question and a restart', async () => {
    const failure = { ...trace('두 번째 질문', 'failed'), steps: [
      { id: 'judge', status: 'failed' as const, elapsedMs: 300, error: 'private-stage-error' },
      { id: 'answer', status: 'skipped' as const, elapsedMs: null },
    ] };
    const { store, writes } = await setup(async req => {
      const question = req.messages.at(-1)!.content;
      if (question === failure.question) throw new ChatError('판정 실패', failure);
      return { reply: '답변', model: 'test', trace: { ...trace(question), steps: [
        { id: 'answer', status: 'completed', elapsedMs: 240, output: 'private-model-output' },
      ] } };
    });
    await store.getState().sendMessage(roomId, '첫 질문');
    await store.getState().sendMessage(roomId, failure.question);
    const saved = JSON.stringify(writes.at(-1));
    expect(saved).not.toContain('private-model-output');
    expect(saved).not.toContain('private-stage-error');
    const resumed = (await setup(async () => { throw Error('unexpected send'); }, saved)).store;
    const [first, , second] = resumed.getState().session.conversations[0].messages;
    expect(first.execution).toMatchObject({ status: 'completed', steps: [{ id: 'answer', status: 'completed', elapsedMs: 240 }] });
    expect(second.execution).toMatchObject({ status: 'failed', steps: [{ id: 'judge', status: 'failed' }, { id: 'answer', status: 'skipped' }] });
    expect(resumed.getState().progressByRoom).toEqual({});
  });
  it('does not consume model quota when the question cannot be saved, and permits retry after recovery', async () => {
    let writable = false;
    const transport = vi.fn(async () => ({ reply: '복구 후 답변', model: 'test' }));
    const store = createSessionStore({
      read: async () => JSON.stringify(saved),
      write: async () => { if (!writable) throw new Error('storage full'); },
    }, transport);
    await store.getState().hydrate();
    await store.getState().sendMessage(roomId, '저장할 질문');
    expect(transport).not.toHaveBeenCalled();
    expect(store.getState().session.conversations[0].messages?.[0].status).toBe('failed');
    expect(store.getState().storageError).toBeTruthy();
    writable = true;
    await store.getState().retryMessage(roomId);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(store.getState().session.conversations[0].messages?.map(m => m.content)).toEqual(['저장할 질문', '복구 후 답변']);
  });
  it('sends only academic context and persists both sides of the conversation', async () => {
    let request: ChatRequest | undefined;
    const { store, writes } = await setup(async body => { request = body; return { reply: '반가워요.', model: 'test' }; });
    expect(await store.getState().sendMessage(roomId, '  안녕하세요  ')).toBe(true);
    expect(request?.academicContext).toEqual({ grade: '2', unitId: 'computing', programId: 'ai' });
    expect(JSON.stringify(request)).not.toContain(profile.name);
    expect(JSON.stringify(request)).not.toContain(profile.studentNumber);
    expect(request?.messages).toEqual([{ role: 'user', content: '안녕하세요' }]);
    const room = writes.at(-1)!.conversations[0];
    expect(request?.pipeline).toBe('genaius');
    expect(request?.evaluation).toEqual({ mode: 'free', benchmarkId: freeBenchmarkId,
      runId: room.reviewRunId, startedAt: room.reviewStartedAt, conversationId: room.reviewRunId,
      turnId: room.messages[0].id, ordinal: 1 });
    expect(room.messages[1].review).toEqual(room.messages[0].review);
    expect(writes.at(-1)?.conversations[0].messages?.map(m => [m.role, m.content, m.status])).toEqual([
      ['user', '안녕하세요', 'complete'], ['assistant', '반가워요.', 'complete'],
    ]);
  });

  it('isolates concurrent rooms for the same professor and keeps the selected professor on out-of-order replies', async () => {
    const requests: ChatRequest[] = [];
    const resolvers: ((reply: { reply: string; model: string }) => void)[] = [];
    const { store } = await setup(body => { requests.push(body); return new Promise(resolve => resolvers.push(resolve)); });
    const first = store.getState().sendMessage(roomId, '첫 방 질문');
    expect(await store.getState().sendMessage(roomId, '중복 질문')).toBe(false);
    const other = (await store.getState().createRoom('ai-001'))!;
    const second = store.getState().sendMessage(other, '둘째 방 질문');
    await store.getState().selectProfessor('computer-011');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map(r => r.professorId)).toEqual(['ai-001', 'ai-001']);
    expect(requests.map(r => r.messages)).toEqual([[{ role: 'user', content: '첫 방 질문' }], [{ role: 'user', content: '둘째 방 질문' }]]);
    expect(requests[0].evaluation?.runId).not.toBe(requests[1].evaluation?.runId);
    resolvers[1]({ reply: '둘째 방 답변', model: 'test' }); await second;
    resolvers[0]({ reply: '첫 방 답변', model: 'test' }); await first;
    const session = store.getState().session;
    expect(session.lastProfessorId).toBe('computer-011');
    expect(session.lastRoomId).toBeNull();
    expect(session.conversations[0].messages.map(m => m.content)).toEqual(['첫 방 질문', '첫 방 답변']);
    expect(session.conversations[1].messages.map(m => m.content)).toEqual(['둘째 방 질문', '둘째 방 답변']);
    expect(store.getState().pendingByRoom).toMatchObject({ [roomId]: false, [other]: false });
    await store.getState().selectProfessor('ai-001');
    expect(store.getState().session.lastRoomId).toBe(other);
    expect(await store.getState().sendMessage('ai-001', '교수가 아닌 방으로 보내기')).toBe(false);
  });

  it('retries a failed send manually without duplicating the user message', async () => {
    let attempts = 0;
    const { store } = await setup(async () => { if (++attempts === 1) throw new Error('한도에 도달했어요.'); return { reply: '재시도 답변', model: 'test' }; });
    expect(await store.getState().sendMessage(roomId, '질문')).toBe(true);
    expect(attempts).toBe(1);
    expect(store.getState().session.conversations[0].messages?.[0].status).toBe('failed');
    expect(store.getState().chatErrors[roomId]).toBeTruthy();
    expect(await store.getState().sendMessage(roomId, '다음 질문')).toBe(false);
    await store.getState().retryMessage(roomId);
    expect(attempts).toBe(2);
    expect(store.getState().session.conversations[0].messages?.map(m => m.content)).toEqual(['질문', '재시도 답변']);
    expect(store.getState().chatErrors[roomId]).toBeNull();
  });

  it('restores an interrupted send without calling the model, then allows an explicit retry', async () => {
    const transport = vi.fn(async () => ({ reply: '복원된 답변', model: 'test' }));
    const raw = JSON.stringify({ ...saved, conversations: [{ ...saved.conversations[0], messages: [{ id: 'pending', role: 'user', content: '중단된 질문', createdAt: 101, status: 'pending' }] }] });
    const { store } = await setup(transport, raw);
    expect(transport).not.toHaveBeenCalled();
    await store.getState().retryMessage(roomId);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(store.getState().session.conversations[0].messages).toHaveLength(2);
  });

  it('continues free chats past eight turns, with the newest seven full pairs and absolute review positions', async () => {
    const requests: ChatRequest[] = [];
    const { store } = await setup(async body => { requests.push(body); return { reply: '가'.repeat(600), model: 'test' }; });
    for (let i = 1; i <= 11; i++) await store.getState().sendMessage(roomId, `질문 ${i}`);
    const messages = requests.at(-1)!.messages;
    expect(messages).toHaveLength(15);
    expect(messages[0].content).toBe('질문 4');
    expect(messages.at(-1)?.content).toBe('질문 11');
    expect(requests.map(r => r.evaluation?.ordinal)).toEqual(Array.from({ length: 11 }, (_, i) => i + 1));
    expect(store.getState().session.conversations[0].messages).toHaveLength(22);
  });

  it('blocks model requests when saved data could not be loaded', async () => {
    const transport = vi.fn(async () => ({ reply: '답변', model: 'test' }));
    const { store } = await setup(transport, '{broken');
    expect(await store.getState().sendMessage('ai-001', '질문')).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });

  it('requires immutable questions in sequence and retries a scripted turn under the same identity after reopening', async () => {
    const script = questions.conversations[0];
    const requests: ChatRequest[] = [];
    const saveTrace = vi.fn(async (_trace: Trace) => {});
    const transport: ChatTransport = async request => {
      requests.push(request);
      const question = request.messages.at(-1)!.content;
      if (requests.length === 1) throw new ChatError('첫 전송 실패', trace(question, 'failed'), { status: 'queued' });
      return { reply: '실제 답변 ' + requests.length, model: 'test', trace: trace(question), reviewSync: { status: 'queued' } };
    };
    const { store, writes } = await setup(transport, undefined, saveTrace);
    const id = (await store.getState().createRoom('ai-001', script.id))!;
    const send = (text: string) => store.getState().sendMessage(id, text);
    expect(requests).toHaveLength(0);
    expect(await send(script.turns[1].question)).toBe(false);
    expect(await send(' ' + script.turns[0].question)).toBe(false);
    expect(await send(script.turns[0].question)).toBe(true);
    expect(await send(script.turns[1].question)).toBe(false);
    expect(await send(script.turns[0].question)).toBe(false);
    const captured = writes.at(-1)!;
    const failed = captured.conversations.find(r => r.id === id)!;
    expect(failed.messages[0]).toMatchObject({ status: 'failed', review: { turnId: script.turns[0].id, ordinal: 1 },
      reviewSync: { status: 'queued' }, traceId: saveTrace.mock.calls[0][0].id });
    const resumed = (await setup(transport, JSON.stringify(captured), saveTrace)).store;
    expect(requests).toHaveLength(1);
    await resumed.getState().retryMessage(id);
    expect(requests[1]).toEqual(requests[0]);
    for (const target of script.turns.slice(1)) {
      expect(await resumed.getState().sendMessage(id, target.question)).toBe(true);
    }
    expect(await resumed.getState().sendMessage(id, script.turns[0].question)).toBe(false);
    const room = resumed.getState().session.conversations.find(r => r.id === id)!;
    expect(room.messages).toHaveLength(script.turns.length * 2);
    expect(room.messages[0].id).toBe(failed.messages[0].id);
    for (const [i, target] of script.turns.entries()) {
      const request = requests[i + 1];
      expect(request.pipeline).toBe('genaius');
      expect(request.evaluation).toEqual({ benchmarkId: questions.id, runId: room.reviewRunId, startedAt: room.reviewStartedAt,
        conversationId: script.id, turnId: target.id });
      expect(request.messages).toEqual(room.messages.slice(0, 2 * i + 1).map(({ role, content }) => ({ role, content })));
      expect(room.messages[i * 2 + 1]).toMatchObject({ review: { ordinal: i + 1, turnId: target.id }, reviewSync: { status: 'queued' } });
    }
    expect(JSON.stringify(room)).not.toContain('large-trace-output');
  });

  it('refuses a general-model or mismatched trace for a scripted question and keeps its place', async () => {
    const script = questions.conversations[0];
    let sends = 0;
    const { store } = await setup(async () => ({ model: 'wrong-response', reply: '어긋난 답변',
      ...(++sends === 1 ? {} : { trace: trace('다른 대화방의 질문') }) }));
    const id = (await store.getState().createRoom('ai-001', script.id))!;
    await store.getState().sendMessage(id, script.turns[0].question);
    await store.getState().retryMessage(id);
    const room = store.getState().session.conversations.find(r => r.id === id)!;
    expect(room.messages).toHaveLength(1);
    expect(room.messages[0]).toMatchObject({ status: 'failed', review: { ordinal: 1, turnId: script.turns[0].id } });
  });

  it('removes old questions, answers, and trace pointers and starts the next room at ordinal one', async () => {
    const old = { version: 1, userId: 'legacy-student', profile, lastProfessorId: 'ai-001', conversations: [{
      id: 'old-room', professorId: 'ai-001', createdAt: 3, lastOpenedAt: 4, messages: [
        { id: 'old-q', role: 'user', status: 'complete', content: '예전 질문', createdAt: 3 },
        { id: 'old-a', role: 'assistant', status: 'complete', content: '예전 답변', createdAt: 4, traceId: 'old-trace' },
      ] }] };
    const requests: ChatRequest[] = [];
    const transport: ChatTransport = async q => { requests.push(q); return { reply: '새 답변', model: 'test' }; };
    const { store, writes } = await setup(transport, JSON.stringify(old));
    const migrated = writes[0];
    expect(requests).toHaveLength(0);
    expect(migrated).toMatchObject({ version: 2, userId: 'legacy-student', profile, lastRoomId: null,
      professorIds: ['ai-001'], conversations: [] });
    expect(await store.getState().sendMessage('old-room', '옛 질문 이어서 보내기')).toBe(false);
    const fresh = (await store.getState().createRoom('ai-001'))!;
    await store.getState().sendMessage(fresh, '새 질문');
    const first = requests[0];
    expect(first.evaluation).toMatchObject({ ordinal: 1, runId: store.getState().session.conversations[0].reviewRunId });
    expect(first.messages.map(m => m.content)).toEqual(['새 질문']);
    const resumed = (await setup(transport, JSON.stringify(writes.at(-1)))).store;
    await resumed.getState().sendMessage(fresh, '다음 질문');
    expect(requests[1].evaluation).toMatchObject({ ordinal: 2, runId: first.evaluation!.runId });
  });

  it('saves a local trace pointer only after its independent record is durable and can retry a storage failure', async () => {
    const evidence = trace('근거가 있는 질문');
    const writeTrace = vi.fn().mockRejectedValueOnce(Error('기기 저장 공간 부족')).mockResolvedValue(undefined);
    const { store, writes } = await setup(async () => ({ reply: '답변', model: 'test', trace: evidence,
      reviewSync: { status: 'queued' } }), undefined, writeTrace);
    await store.getState().sendMessage(roomId, evidence.question);
    expect(store.getState().storageError).toContain('실행 기록');
    expect(writes.at(-1)?.conversations[0].messages[1]).not.toHaveProperty('traceId');
    await store.getState().retrySave();
    expect(store.getState().storageError).toBeNull();
    expect(writes.at(-1)?.conversations[0].messages[1]).toMatchObject({ traceId: evidence.id, reviewSync: { status: 'queued' } });
    expect(JSON.stringify(writes)).not.toContain('large-trace-output');
  });

  it('keeps an unconfirmed answer and its trace through restart and network failure, then completes the original slot', async () => {
    const evidence = trace('재시도할 질문');
    const failedRetry = trace(evidence.question, 'failed');
    const requests: ChatRequest[] = [];
    const saveTrace = vi.fn(async (_trace: Trace) => {});
    const transport: ChatTransport = async req => {
      requests.push(req);
      if (requests.length === 1) return { reply: '임시 답변', model: 'test', sources: [], trace: evidence,
        reviewSync: { status: 'unavailable', reason: 'queue_full' } };
      if (requests.length === 2) throw new ChatError('연결 실패');
      if (requests.length === 3) throw new ChatError('검색 중단', failedRetry, { status: 'queued' });
      return { reply: '저장된 답변', model: 'test', trace: trace(evidence.question), reviewSync: { status: 'queued' } };
    };
    const { store, writes } = await setup(transport, undefined, saveTrace);
    await store.getState().sendMessage(roomId, evidence.question);
    const failed = writes.at(-1)!;
    expect(failed.conversations[0].messages[0]).toMatchObject({ status: 'failed', traceId: evidence.id,
      reviewSync: { status: 'unavailable', reason: 'queue_full' }, unconfirmedReply: { content: '임시 답변', sources: [] } });
    const resumed = (await setup(transport, JSON.stringify(failed), saveTrace)).store;
    expect(await resumed.getState().sendMessage(roomId, '다른 질문')).toBe(false);
    await resumed.getState().retryMessage(roomId);
    expect(resumed.getState().session.conversations[0].messages[0]).toMatchObject({ status: 'failed', traceId: evidence.id,
      unconfirmedReply: { content: '임시 답변' } });
    await resumed.getState().retryMessage(roomId);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[2]).toEqual(requests[0]);
    expect(resumed.getState().session.conversations[0].messages[0]).toMatchObject({ status: 'failed', traceId: failedRetry.id,
      unconfirmedReply: { content: '임시 답변', traceId: evidence.id } });
    await resumed.getState().retryMessage(roomId);
    expect(requests[3]).toEqual(requests[0]);
    const [asked, reply] = resumed.getState().session.conversations[0].messages;
    expect(asked).not.toHaveProperty('unconfirmedReply');
    expect(asked).not.toHaveProperty('traceId');
    expect(reply).toMatchObject({ content: '저장된 답변', review: { ordinal: 1 } });
  });

  it('accepts redacted free traces on failure and success, while keeping the original local question for retry', async () => {
    const question = '학번 20264444의 질문';
    const masked = { ...trace('학번 [비공개]의 질문'), privateFieldsRedacted: true };
    const writeTrace = vi.fn(async (_trace: Trace) => {});
    let attempt = 0;
    const { store } = await setup(async () => {
      if (++attempt === 1) throw new ChatError('답변 실패', { ...masked, status: 'failed' }, { status: 'queued' });
      return { reply: '답변', model: 'test', trace: masked, reviewSync: { status: 'queued' } };
    }, undefined, writeTrace);
    await store.getState().sendMessage(roomId, question);
    expect(store.getState().session.conversations[0].messages[0]).toMatchObject({ content: question, status: 'failed', traceId: masked.id });
    await store.getState().retryMessage(roomId);
    expect(store.getState().session.conversations[0].messages[1]).toMatchObject({ content: '답변', status: 'complete', traceId: masked.id });
    expect(writeTrace).toHaveBeenCalledTimes(2);
  });
});
