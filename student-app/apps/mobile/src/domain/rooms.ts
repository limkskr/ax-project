import { getProfessor } from '../catalog';
import questions from '../evaluation/questions.json';
import type { Script } from '../evaluation/types';
import type { Conversation, ReviewTurn, SessionData } from './types';

export const freeBenchmarkId = 'free-genaius-v1';
export const getScript = (id: string | undefined): Script | undefined =>
  questions.conversations.find(script => script.id === id);

export function newClientId(now = Date.now()): string {
  return globalThis.crypto?.randomUUID?.() ??
    now.toString(36).padStart(7, '0') + '-' + Math.random().toString(36).slice(2, 12).padEnd(10, '0');
}

export function emptySession(userId: string): SessionData {
  return {
    version: 2, userId, profile: null, professorIds: [], conversations: [],
    lastProfessorId: null, lastRoomId: null,
  };
}

export function mostRecentRoom(rooms: Conversation[], professorId: string) {
  return rooms.reduce<Conversation | undefined>((latest, room) =>
    room.professorId === professorId && (!latest || latest.lastOpenedAt <= room.lastOpenedAt) ? room : latest,
  undefined);
}

function nextOpenedAt(state: SessionData, professorId: string, now: number) {
  const latest = mostRecentRoom(state.conversations, professorId);
  return latest ? Math.max(now, latest.lastOpenedAt + 1) : now;
}

function includeProfessor(state: SessionData, id: string) {
  return state.professorIds.includes(id) ? state.professorIds : [...state.professorIds, id];
}

export function createConversation(state: SessionData, professorId: string, scriptId?: string, now = Date.now()): SessionData {
  if (!getProfessor(professorId) || (scriptId !== undefined && !getScript(scriptId))) return state;
  const room: Conversation = {
    id: newClientId(now), professorId, createdAt: now, lastOpenedAt: nextOpenedAt(state, professorId, now),
    pipeline: 'genaius', reviewRunId: newClientId(now), reviewStartedAt: new Date(now).toISOString(), messages: [],
    ...(scriptId !== undefined ? { mode: 'scripted', scriptId } : { mode: 'free' }),
  };
  return { ...state, professorIds: includeProfessor(state, professorId), conversations: [...state.conversations, room],
    lastProfessorId: professorId, lastRoomId: room.id };
}

export function openRoom(state: SessionData, roomId: string, now = Date.now()): SessionData {
  const room = state.conversations.find(row => row.id === roomId);
  if (!room || !getProfessor(room.professorId) || state.lastRoomId === roomId) return state;
  const lastOpenedAt = nextOpenedAt(state, room.professorId, now);
  return { ...state, lastProfessorId: room.professorId, lastRoomId: room.id,
    conversations: state.conversations.map(row => row.id === roomId ? { ...row, lastOpenedAt } : row) };
}

export function openProfessor(state: SessionData, professorId: string): SessionData {
  if (!getProfessor(professorId)) return state;
  const room = mostRecentRoom(state.conversations, professorId);
  if (room) return openRoom(state, room.id);
  if (state.lastProfessorId === professorId && state.lastRoomId === null) return state;
  return { ...state, professorIds: includeProfessor(state, professorId), lastProfessorId: professorId, lastRoomId: null };
}

export function nextReviewTurn(room: Conversation, content: string, clientId: string): ReviewTurn | null {
  if (room.mode === 'free') {
    const lastAnswer = room.messages.findLast(message => message.role === 'assistant' && message.review);
    return { ordinal: (lastAnswer?.review?.ordinal ?? 0) + 1, turnId: clientId };
  }
  const script = getScript(room.scriptId);
  if (!script) return null;
  let completed = 0;
  for (let index = 0; index < room.messages.length; index += 2) {
    const question = room.messages[index], answer = room.messages[index + 1];
    const target = script.turns[completed];
    if (!target || question.role !== 'user' || question.content !== target.question ||
      question.review?.turnId !== target.id || question.review.ordinal !== completed + 1) return null;
    if (!answer) {
      if (question.status === 'complete') return null;
      break;
    }
    if (question.status !== 'complete' || answer.role !== 'assistant' || answer.status !== 'complete' ||
      answer.review?.turnId !== target.id || answer.review.ordinal !== completed + 1) return null;
    completed++;
  }
  const next = script.turns[completed];
  return next && content === next.question ? { ordinal: completed + 1, turnId: next.id } : null;
}
