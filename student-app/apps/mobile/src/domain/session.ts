import retiredScripts from '../evaluation/retired-scripts.json';
import { getProfessor } from '../catalog';
import { validateProfile } from './profile';
import { readExecutionSummary } from './progress';
import { emptySession, mostRecentRoom, newClientId } from './rooms';
import { parseSources, parseSearchInfo } from './sources';
import type { ChatMessage, Conversation, ProfileInput, ReviewSync, ReviewTurn, SessionData, StudentProfile } from './types';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
function invalid(): never { throw new Error('저장된 정보를 읽지 못했어요. 다시 시도해 주세요.'); }

function readProfile(p: unknown): StudentProfile | null {
  if (p === null) return null;
  if (!object(p) || typeof p.name !== 'string' || typeof p.studentNumber !== 'string' ||
    typeof p.grade !== 'string' || typeof p.unitId !== 'string' ||
    !(p.programId === null || typeof p.programId === 'string') ||
    Object.keys(validateProfile(p as ProfileInput)).length) return invalid();
  return { name: p.name, studentNumber: p.studentNumber, grade: p.grade, unitId: p.unitId, programId: p.programId };
}

function readTurn(value: unknown): ReviewTurn | undefined {
  if (value === undefined) return undefined;
  if (!object(value) || !text(value.turnId) || !finite(value.ordinal) ||
    !Number.isSafeInteger(value.ordinal) || value.ordinal < 1) return invalid();
  return { turnId: value.turnId, ordinal: value.ordinal };
}

export function readReviewSync(value: unknown): ReviewSync | undefined {
  if (!object(value) || !text(value.status) || value.status.length > 80) return undefined;
  return { status: value.status, ...(text(value.reason) && value.reason.length <= 160 ? { reason: value.reason } : {}) };
}

function readMessage(value: unknown): ChatMessage {
  if (!object(value) || !text(value.id) || (value.role !== 'user' && value.role !== 'assistant') ||
    !text(value.content) || !finite(value.createdAt) ||
    (value.status !== 'pending' && value.status !== 'complete' && value.status !== 'failed') ||
    (value.role === 'assistant' && value.status !== 'complete')) return invalid();
  const review = readTurn(value.review);
  const reviewSync = review && readReviewSync(value.reviewSync);
  const execution = value.role === 'user' && value.status !== 'pending' && readExecutionSummary(value.execution);
  const reply = value.unconfirmedReply;
  const unconfirmedReply = value.role === 'user' && value.status !== 'complete' && object(reply) && text(reply.content)
    ? { content: reply.content, ...(text(reply.traceId) && reply.traceId.length <= 100 && { traceId: reply.traceId }),
      ...(reply.sources !== undefined && { sources: parseSources(reply.sources) }),
      ...(reply.search !== undefined && { search: parseSearchInfo(reply.search) }) } : undefined;
  return {
    id: value.id, role: value.role, content: value.content, createdAt: value.createdAt,
    status: value.status === 'pending' ? 'failed' : value.status,
    ...(value.pipeline === 'genaius' ? { pipeline: 'genaius' } : {}),
    ...(text(value.traceId) && value.traceId.length <= 100 ? { traceId: value.traceId } : {}),
    ...(review && { review }), ...(reviewSync && { reviewSync }), ...(unconfirmedReply && { unconfirmedReply }),
    ...(execution && { execution }),
    ...(value.status === 'failed' && text(value.error) && value.error.length <= 4096 ? { error: value.error } : {}),
    ...(value.role === 'assistant' && value.sources !== undefined ? { sources: parseSources(value.sources) } : {}),
    ...(value.role === 'assistant' && value.search !== undefined ? { search: parseSearchInfo(value.search) } : {}),
  };
}

function readRoom(value: unknown): Conversation {
  if (!object(value) || !text(value.id) || !text(value.professorId) ||
    !finite(value.createdAt) || !finite(value.lastOpenedAt) ||
    !Array.isArray(value.messages)) return invalid();
  const messages: ChatMessage[] = value.messages.map(readMessage);
  if (new Set(messages.map(m => m.id)).size !== messages.length) return invalid();
  const base = { id: value.id, professorId: value.professorId, createdAt: value.createdAt,
    lastOpenedAt: value.lastOpenedAt, pipeline: 'genaius' as const, messages };
  if (!text(value.reviewRunId) || !text(value.reviewStartedAt) || !Number.isFinite(Date.parse(value.reviewStartedAt)) ||
    value.pipeline !== 'genaius') return invalid();
  const header = { ...base, reviewRunId: value.reviewRunId, reviewStartedAt: value.reviewStartedAt };
  if (value.mode === 'scripted' && text(value.scriptId)) return { ...header, mode: 'scripted', scriptId: value.scriptId };
  if (value.mode === 'free' && value.scriptId === undefined) return { ...header, mode: 'free' };
  return invalid();
}

/** Only identity, valid academic profile, and selected professors survive the old storage epoch. */
export function profileFromOldStorage(raw: string | null): SessionData {
  let value: unknown;
  try { value = raw === null ? null : JSON.parse(raw); } catch { value = null; }
  const session = emptySession(object(value) && text(value.userId) ? value.userId : newClientId());
  if (!object(value)) return session;
  const previouslySelected = Array.isArray(value.professorIds) ? value.professorIds : [];
  const rooms = Array.isArray(value.conversations) ? value.conversations : [];
  const ids: unknown[] = [...previouslySelected, ...rooms.map(room => room?.professorId), value.lastProfessorId];
  session.professorIds = [...new Set(ids.filter((id): id is string => text(id) && !!getProfessor(id)))];
  if (text(value.lastProfessorId) && session.professorIds.includes(value.lastProfessorId)) session.lastProfessorId = value.lastProfessorId;
  try { session.profile = readProfile(value.profile); } catch { /* An unreadable old profile can be entered again. */ }
  return session;
}

export function restoreSession(raw: string | null): { session: SessionData; needsSave: boolean; retiredTraceIds?: string[] } | null {
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (!object(value) || (value.version !== 1 && value.version !== 2) || !text(value.userId) ||
    !Array.isArray(value.conversations)) return invalid();
  if (value.version === 1) return { session: profileFromOldStorage(raw), needsSave: true };
  const remaining = value.conversations.filter(room => !(room?.mode === 'scripted' && retiredScripts.includes(room.scriptId)));
  const traces = (rooms: typeof remaining) => rooms.flatMap(room =>
    Array.isArray(room?.messages) ? room.messages.flatMap((message: Record<string, unknown>) =>
      [message?.traceId, object(message?.unconfirmedReply) && message.unconfirmedReply.traceId].filter(text)) : []);
  const removed = value.conversations.filter(room => room?.mode === 'scripted' && retiredScripts.includes(room.scriptId));
  const retainedTraceIds = new Set(traces(remaining));
  const retiredTraceIds = [...new Set<string>(traces(removed))].filter(id => !retainedTraceIds.has(id));
  const conversations = remaining.map(readRoom);
  if (new Set(conversations.map(room => room.id)).size !== conversations.length) return invalid();
  if (new Set(conversations.map(room => room.reviewRunId)).size !== conversations.length) return invalid();
  const lastProfessorId = text(value.lastProfessorId) && getProfessor(value.lastProfessorId) ? value.lastProfessorId : null;
  const lastRoom = conversations.find(room => room.id === value.lastRoomId && room.professorId === lastProfessorId) ??
    (lastProfessorId ? mostRecentRoom(conversations, lastProfessorId) : undefined);
  const selected = Array.isArray(value.professorIds) ? value.professorIds.filter(text) : [];
  const professorIds = [...new Set([...selected, ...conversations.map(room => room.professorId),
    ...(lastProfessorId ? [lastProfessorId] : [])])];
  const interrupted = remaining.some(room =>
    room.messages.some((message: Record<string, unknown>) => message.status === 'pending'));
  return { session: { version: 2, userId: value.userId, profile: readProfile(value.profile),
    conversations, professorIds, lastProfessorId, lastRoomId: lastRoom?.id ?? null }, ...(retiredTraceIds.length > 0 && { retiredTraceIds }), needsSave: interrupted || remaining.length !== value.conversations.length };
}

export function readPersistedSession(raw: string | null): SessionData | null {
  return restoreSession(raw)?.session ?? null;
}
