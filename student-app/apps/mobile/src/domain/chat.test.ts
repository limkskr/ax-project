import { describe, expect, it, vi } from 'vitest';
import { readPersistedSession } from './session';
import { createConversation, emptySession } from './rooms';
import { reviewTurnUrl } from './chat';
import questions from '../evaluation/__fixtures__/catalog.json';

vi.mock('../evaluation/catalog', async () => import('../evaluation/__fixtures__/catalog.json'));

const old = { version: 1, userId: 'student', profile: null, lastProfessorId: 'ai-001',
  conversations: [{ professorId: 'ai-001', id: 'window', createdAt: 100, lastOpenedAt: 100 }] };
const current = createConversation(emptySession('student'), 'ai-001');
describe('chat history recovery', () => {
  it('pins a live review to its own free or scripted run, conversation, and absolute turn', () => {
    const free = current.conversations[0];
    const scriptId = questions.conversations[0].id;
    const scripted = createConversation(current, 'ai-001', scriptId).conversations.at(-1)!;
    const turn = { ordinal: 3, turnId: 'not-in-the-link' };
    const base = 'https://review.invalid/rag-evaluation/dialogues';
    const params = (url: string) => Object.fromEntries(new URL(url).searchParams);
    expect(params(reviewTurnUrl(base, free, turn, true))).toEqual({
      run: free.reviewRunId, conversation: free.reviewRunId, view: 'free', turn: '3', tab: 'pipeline',
    });
    expect(params(reviewTurnUrl(base, scripted, turn, true))).toEqual({
      run: scripted.reviewRunId, conversation: scriptId, turn: '3', tab: 'pipeline',
    });
    expect(params(reviewTurnUrl(base, free, turn))).toEqual({ view: 'free', run: free.reviewRunId, turn: '3' });
  });
  it('keeps professor selection and identity from version one and removes its rooms', () => {
    const restored = readPersistedSession(JSON.stringify(old));
    expect(restored).toMatchObject({ version: 2, userId: old.userId, lastProfessorId: 'ai-001', lastRoomId: null, conversations: [] });
  });
  it('keeps completed history and turns interrupted sends into manual retries', () => {
    const messages = [
      { id: '1', role: 'user', content: '첫 질문', createdAt: 110, status: 'complete' },
      { id: '2', role: 'assistant', content: '첫 답변', createdAt: 120, status: 'complete' },
      { id: '3', role: 'user', content: '전송 중 질문', createdAt: 130, status: 'pending' },
    ];
    const saved = { ...current, conversations: [{ ...current.conversations[0], messages }] };
    const restored = readPersistedSession(JSON.stringify(saved));
    expect(restored?.conversations[0].messages).toEqual([messages[0], messages[1], { ...messages[2], status: 'failed' }]);
  });
  it('rejects malformed messages instead of silently erasing the saved chat', () => {
    const saved = { ...current, conversations: [{ ...current.conversations[0], messages: [{ id: 'x', role: 'system', content: 'invalid', createdAt: 1, status: 'complete' }] }] };
    expect(() => readPersistedSession(JSON.stringify(saved))).toThrow();
  });
});
