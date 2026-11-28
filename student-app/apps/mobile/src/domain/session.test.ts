import { describe, expect, it } from 'vitest';
import { validateProfile } from './profile';
import { createConversation, emptySession, openProfessor, openRoom } from './rooms';
import retiredScripts from '../evaluation/retired-scripts.json';
import { readPersistedSession, restoreSession } from './session';
import type { ProfileInput } from './types';
const profile: ProfileInput = { name: '금오인', studentNumber: '20261001', grade: '2', unitId: 'computing', programId: 'ai' };
describe('profile validation', () => {
  it('requires basic info without inventing an exact student-number length', () => {
    expect(validateProfile({ ...profile, name: '   ', studentNumber: 'ab12' })).toEqual({
      name: '이름을 입력해 주세요.', studentNumber: '학번은 숫자로 입력해 주세요.'
    });
    expect(validateProfile({ ...profile, studentNumber: '01234' })).toEqual({});
  });
  it('rejects a major from a different faculty', () => {
    expect(validateProfile({ ...profile, programId: 'environment' }).programId).toBeTruthy();
  });
  it('requires a deliberate selection but accepts an undeclared major', () => {
    expect(validateProfile({ ...profile, programId: undefined }).programId).toBeTruthy();
    expect(validateProfile({ ...profile, programId: null })).toEqual({});
    expect(validateProfile({ ...profile, unitId: 'undeclared', programId: null })).toEqual({});
  });
  it('does not allow a general-education unit as the student major', () => {
    expect(validateProfile({ ...profile, unitId: 'general', programId: null }).unitId).toBeTruthy();
  });
});
describe('professors and rooms', () => {
  it('remembers an empty professor and reopens the most recently selected room, even on same-millisecond selections', () => {
    const state = { ...emptySession('student-a'), profile: { ...profile, programId: 'ai' } };
    const starter = openProfessor(state, 'computer-011');
    expect(starter.conversations).toHaveLength(0);
    expect(starter.lastRoomId).toBeNull();
    const once = createConversation(starter, 'computer-011', undefined, 100);
    const twice = createConversation(once, 'computer-011', undefined, 100);
    expect(twice.lastRoomId).not.toBe(once.lastRoomId);
    const reopened = openRoom(twice, once.lastRoomId!, 100);
    const emptyProfessor = openProfessor(reopened, 'ai-001');
    expect(emptyProfessor.professorIds).toEqual(['computer-011', 'ai-001']);
    expect(emptyProfessor.lastRoomId).toBeNull();
    const again = openProfessor(emptyProfessor, 'computer-011');
    expect(again.conversations).toHaveLength(2);
    expect(again.lastRoomId).toBe(once.lastRoomId);
    expect(again.profile?.programId).toBe('ai');
    expect(again.lastProfessorId).toBe('computer-011');
  });
  it('keeps two homonym professor windows separate', () => {
    const a = createConversation(emptySession('student-a'), 'environment-002');
    const b = createConversation(a, 'electronics-019');
    expect(b.conversations.map(c => c.professorId)).toEqual(['environment-002', 'electronics-019']);
  });
  it('does not create windows for an unknown professor ID', () => {
    const state = emptySession('student-a');
    expect(createConversation(state, 'missing-id')).toBe(state);
    expect(createConversation(state, 'ai-001', 'unknown script')).toBe(state);
  });
});
describe('saved session restore', () => {
  it('restores the persisted profile and last opened professor', () => {
    const state = createConversation({ ...emptySession('student-a'), profile: { ...profile, programId: 'ai' } }, 'ai-001');
    expect(readPersistedSession(JSON.stringify(state))).toEqual(state);
  });
  it('rejects corrupted or unsupported data instead of silently overwriting it', () => {
    expect(() => readPersistedSession('{broken')).toThrow();
    expect(() => readPersistedSession(JSON.stringify({ version: 2 }))).toThrow();
    expect(readPersistedSession(null)).toBeNull();
  });
  it('retains each selected professor just once and discards legacy rooms and invalid last selection', () => {
    const state = { version: 1, userId: 'student-a', profile: null, conversations: [
      { id: 'a', professorId: 'ai-001', createdAt: 100, lastOpenedAt: 100 },
      { id: 'b', professorId: 'ai-001', createdAt: 200, lastOpenedAt: 200 }
    ], lastProfessorId: 'unknown' };
    const restored = readPersistedSession(JSON.stringify(state));
    expect(restored?.conversations).toEqual([]);
    expect(restored?.professorIds).toEqual(['ai-001']);
    expect(restored?.lastProfessorId).toBeNull();
    expect(restored?.lastRoomId).toBeNull();
    expect(readPersistedSession(JSON.stringify(restored))).toEqual(restored);
  });
});

it('removes retired rooms and their traces while retaining a private conversation and its selection', () => {
  const session = createConversation(emptySession('student'), 'ai-001');
  const current = session.conversations[0];
  const message = { id: 'user', role: 'user', content: '개인 대화', createdAt: 1, status: 'complete', traceId: 'shared' };
  const kept = { ...current, messages: [message] };
  const removed = { ...current, id: 'retired', mode: 'scripted', scriptId: retiredScripts[0],
    reviewRunId: 'retired-run', messages: [message, { ...message, id: 'other', traceId: 'retired-trace' }] };
  const restored = restoreSession(JSON.stringify({ ...session, conversations: [kept, removed], lastRoomId: removed.id }));
  expect(restored?.needsSave).toBe(true);
  expect(restored?.retiredTraceIds).toEqual(['retired-trace']);
  expect(restored?.session.conversations).toEqual([kept]);
  expect(restored?.session.lastRoomId).toBe(current.id);
  expect(restoreSession(JSON.stringify(restored?.session))?.needsSave).toBe(false);
});
