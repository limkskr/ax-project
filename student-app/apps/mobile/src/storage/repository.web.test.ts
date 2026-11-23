import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConversation } from '../domain/rooms';
import { readPersistedSession } from '../domain/session';
import { repository } from './repository.web';

const legacyKey = 'kit-professor-ai-session-v1';
const currentKey = 'kit-professor-ai-session-v2';
const profile = { name: '금오인', studentNumber: '20260001', grade: '2', unitId: 'computing', programId: 'ai' };
const legacy = { version: 1, userId: 'student', profile, lastProfessorId: 'ai-001',
  conversations: [{ id: 'obsolete-room', professorId: 'ai-001', messages: [{ content: 'old private transcript' }] }] };

function browser(raw: string | null) {
  const items = new Map<string, string>();
  if (raw !== null) items.set(legacyKey, raw);
  const databases = new Set(['kit-rag-evaluations', 'unrelated']);
  let blocked = false;
  const deleteDatabase = vi.fn((name: string) => {
    const request = {} as IDBOpenDBRequest;
    queueMicrotask(() => {
      if (blocked) request.onblocked?.call(request, {} as IDBVersionChangeEvent);
      else { databases.delete(name); request.onsuccess?.call(request, {} as Event); }
    });
    return request;
  });
  vi.stubGlobal('window', {
    localStorage: { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, val: string) => items.set(key, val),
      removeItem: (key: string) => items.delete(key) }, indexedDB: { deleteDatabase },
  });
  return { items, databases, deleteDatabase, setBlocked: (value: boolean) => { blocked = value; } };
}
afterEach(() => vi.unstubAllGlobals());

describe('web room storage cutover', () => {
  it.each([1, 2])('deletes data from the old key even when its internal version is %i, preserving newly created rooms on reload', async version => {
    const { items, databases, deleteDatabase } = browser(JSON.stringify({ ...legacy, version }));
    const first = readPersistedSession(await repository.read())!;
    expect(first).toMatchObject({ profile, userId: 'student', professorIds: ['ai-001'], lastProfessorId: 'ai-001',
      lastRoomId: null, conversations: [] });
    expect(items.has(legacyKey)).toBe(false);
    expect(items.get(currentKey)).not.toContain('old private transcript');
    expect(databases).toEqual(new Set(['unrelated']));
    const current = createConversation(first, 'ai-001');
    current.conversations[0].messages.push({ id: 'new', role: 'user', content: '신규 질문', createdAt: 1, status: 'failed' });
    await repository.write(current);
    databases.add('kit-rag-evaluations-v2');
    expect(readPersistedSession(await repository.read())).toEqual(current);
    expect(deleteDatabase).toHaveBeenCalledTimes(1);
    expect(databases.has('kit-rag-evaluations-v2')).toBe(true);
  });

  it('retries a blocked deletion after restart without restoring stale material or overwriting the new session', async () => {
    const { items, databases, setBlocked } = browser(JSON.stringify(legacy));
    setBlocked(true);
    await expect(repository.read()).rejects.toThrow('다른 교수 AI 탭');
    expect(items.has(legacyKey)).toBe(false);
    expect(items.has('kit-professor-ai-legacy-cleared-v2')).toBe(false);
    const snapshot = items.get(currentKey)!;
    setBlocked(false);
    expect(await repository.read()).toBe(snapshot);
    expect(databases.has('kit-rag-evaluations')).toBe(false);
  });

  it('also deletes stored evaluations for the former standalone evaluation screen with no saved session', async () => {
    const { databases } = browser(null);
    await repository.read();
    expect(databases.has('kit-rag-evaluations')).toBe(false);
  });
});
