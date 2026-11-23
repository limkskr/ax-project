import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest } from '../domain/chat';
import type { ProgressEvent } from '../domain/progress';
import { chatTransport } from './chat-client';

vi.mock('expo-constants', () => ({ default: { expoConfig: {} } }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));

const question: ChatRequest = { pipeline: 'genaius', professorId: 'ai-001',
  academicContext: { grade: '2', unitId: 'computing', programId: 'ai' }, messages: [{ role: 'user', content: '테스트 질문' }] };
const token = 'a'.repeat(43);
const time = '2026-11-23T00:00:00.000Z';
const trace = { id: 'trace-one', pipeline: 'genaius', question: '테스트 질문', status: 'completed', elapsedMs: 1000, steps: [] };
const answer = () => Response.json({ reply: '테스트 답변', model: 'test', trace, reviewSync: { status: 'queued' } });
const progress = { traceId: trace.id, status: 'running', revision: 3, startedAt: time, updatedAt: time, elapsedMs: 500,
  privatePrompt: 'hidden', steps: [{ id: 'judge', status: 'running', startedAt: time, elapsedMs: null,
    batch: 2, batches: 3, phase: 'rate_limit', retryAt: '2026-11-23T00:00:05.000Z', attempt: 2, question: 'hidden' }] };

describe('live chat transport', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('uses an in-memory header, recovers after a failed poll and stops polling as soon as the answer arrives', async () => {
    const events: ProgressEvent[] = [];
    const requests: { url: string; method: string; headers: Headers; body?: BodyInit | null }[] = [];
    let finishChat!: (value: Response) => void;
    const pendingChat = new Promise<Response>(resolve => { finishChat = resolve; });
    let polls = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, method: init.method!, headers: new Headers(init.headers), body: init.body });
      if (url.endsWith('/api/chat')) return pendingChat;
      if (init.method === 'POST') return Response.json({ token });
      polls++;
      if (polls === 1) return Response.json({ progress: null });
      if (polls === 2) return new Response(null, { status: 503 });
      return Response.json({ progress });
    });
    const result = chatTransport(question, event => events.push(event));
    await vi.advanceTimersByTimeAsync(10000);
    const mint = requests.find(r => r.method === 'POST' && r.url.endsWith('/progress'));
    expect(mint).toBeDefined();
    expect(mint?.body).toBeUndefined();
    const chat = requests.filter(r => r.url.endsWith('/api/chat'));
    expect(chat).toHaveLength(1);
    expect(chat[0].headers.get('X-GenAIus-Progress')).toBe(token);
    expect(JSON.parse(String(chat[0].body))).toEqual(question);
    expect(requests.filter(r => r.method === 'GET').every(r => r.headers.get('X-GenAIus-Progress') === token)).toBe(true);
    expect(requests.every(r => !r.url.includes(token))).toBe(true);
    expect(events.some(e => e.type === 'reconnecting')).toBe(true);
    const latest = events.findLast(e => e.type === 'snapshot');
    expect(latest).toMatchObject({ snapshot: { traceId: trace.id, steps: [{ id: 'judge', phase: 'rate_limit', batch: 2, batches: 3, attempt: 2 }] } });
    expect(JSON.stringify(events)).not.toContain('hidden');
    finishChat(answer());
    expect(await result).toMatchObject({ reply: '테스트 답변', trace });
    const before = polls;
    await vi.advanceTimersByTimeAsync(15000);
    expect(polls).toBe(before);
  });

  it.each(['unsupported', 'malformed', 'unresponsive'])('still submits once with %s progress registration', async mode => {
    const calls: { url: string; headers: Headers }[] = [];
    const events: ProgressEvent[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      if (url.endsWith('/api/chat')) return Promise.resolve(answer());
      if (mode === 'unsupported') return Promise.resolve(new Response(null, { status: 404 }));
      if (mode === 'malformed') return Promise.resolve(Response.json({ token: 'invalid' }));
      return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(Error('timeout'))));
    });
    const result = chatTransport(question, event => events.push(event));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toMatchObject({ reply: '테스트 답변' });
    expect(events.map(e => e.type)).toContain('unavailable');
    const chats = calls.filter(r => r.url.endsWith('/api/chat'));
    expect(chats).toHaveLength(1);
    expect(chats[0].headers.has('X-GenAIus-Progress')).toBe(false);
  });
  it('keeps the server-reported encoder queue, encoding, and scoring phases distinct', async () => {
    let finish!: (response: Response) => void;
    const pendingChat = new Promise<Response>(resolve => { finish = resolve; });
    const events: ProgressEvent[] = [];
    let revision = 1;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/chat')) return pendingChat;
      if (init.method === 'POST') return Response.json({ token });
      const count = revision++;
      return Response.json({ progress: { ...progress, revision: count, steps: [
        { id: 'dense1', status: 'running', elapsedMs: count, phase: count === 1 ? 'encoding' : 'scoring' },
        { id: 'dense2', status: 'running', elapsedMs: count, phase: 'encoder_queue' },
      ] } });
    });
    const result = chatTransport(question, event => events.push(event));
    await vi.advanceTimersByTimeAsync(2500);
    const snapshots = events.flatMap(e => e.type === 'snapshot' ? [e.snapshot.steps.map(s => s.phase)] : []);
    expect(snapshots[0]).toEqual(['encoding', 'encoder_queue']);
    expect(snapshots.at(-1)).toEqual(['scoring', 'encoder_queue']);
    finish(answer());
    await result;
  });
  it('continues monitoring after a stale or unrelated terminal snapshot until this run actually finishes', async () => {
    let finish!: (response: Response) => void;
    const pendingChat = new Promise<Response>(resolve => { finish = resolve; });
    const events: ProgressEvent[] = [];
    const finished = { ...progress, status: 'completed', steps: [{ id: 'judge', status: 'completed', elapsedMs: 500 }] };
    const reads = [progress, { ...finished, traceId: 'unrelated', revision: 12 }, { ...finished, revision: 2 }, { ...finished, revision: 4 }];
    let index = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/chat')) return pendingChat;
      if (init.method === 'POST') return Response.json({ token });
      return Response.json({ progress: reads[index++] });
    });
    const result = chatTransport(question, e => events.push(e));
    await vi.advanceTimersByTimeAsync(20000);
    const observed = events.flatMap(e => e.type === 'snapshot' ? [[e.snapshot.traceId, e.snapshot.revision]] : []);
    expect(observed).toEqual([[trace.id, 3], [trace.id, 4]]);
    expect(index).toBe(4);
    finish(answer());
    await result;
  });
});
