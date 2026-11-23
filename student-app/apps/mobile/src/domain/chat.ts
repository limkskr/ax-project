import questions from '../evaluation/questions.json';
import type { Trace } from '../evaluation/types';
import { freeBenchmarkId } from './rooms';
import type { ProgressEvent } from './progress';
import type { AnswerSource, ChatMessage, Conversation, ReviewSync, ReviewTurn, SearchInfo, StudentProfile } from './types';

type Evaluation = {
  benchmarkId: string; conversationId: string; turnId: string; runId: string; startedAt: string;
} & ({ mode: 'free'; ordinal: number } | { mode?: never; ordinal?: never });

export type ChatRequest = {
  pipeline: 'genaius';
  evaluation?: Evaluation;
  professorId: string;
  academicContext: Pick<StudentProfile, 'grade' | 'unitId' | 'programId'>;
  messages: { role: 'user' | 'assistant'; content: string }[];
};
export type ChatTransport = (request: ChatRequest, reportProgress?: (event: ProgressEvent) => void) => Promise<{
  reply: string; model: string; sources?: AnswerSource[]; search?: SearchInfo; trace?: Trace; reviewSync?: ReviewSync;
}>;

export function hasReviewReceipt(receipt?: ReviewSync) {
  return receipt !== undefined && ['queued', 'already_queued', 'synced', 'sent'].includes(receipt.status);
}

export function roomEvaluation(room: Conversation, turn: ReviewTurn): Evaluation {
  const run = { runId: room.reviewRunId, startedAt: room.reviewStartedAt, turnId: turn.turnId };
  return room.mode === 'scripted'
    ? { ...run, benchmarkId: questions.id, conversationId: room.scriptId }
    : { ...run, benchmarkId: freeBenchmarkId, conversationId: room.reviewRunId, mode: 'free', ordinal: turn.ordinal };
}

export function reviewTurnUrl(base: string, room: Conversation, turn: ReviewTurn, live = false) {
  const url = new URL(base);
  const target = roomEvaluation(room, turn);
  url.searchParams.set('run', target.runId);
  if (room.mode === 'free') url.searchParams.set('view', 'free');
  if (live || room.mode === 'scripted') url.searchParams.set('conversation', target.conversationId);
  url.searchParams.set('turn', String(turn.ordinal));
  if (live) url.searchParams.set('tab', 'pipeline');
  return url.href;
}

export function buildChatRequest(professorId: string, profile: StudentProfile, history: ChatMessage[], evaluation?: Evaluation): ChatRequest {
  const recent = history.filter(message => message.status !== 'failed').slice(-15);
  if (recent[0]?.role === 'assistant') recent.shift();
  return { professorId, pipeline: 'genaius', ...(evaluation && { evaluation }),
    academicContext: { grade: profile.grade, unitId: profile.unitId, programId: profile.programId },
    messages: recent.map(({ role, content }) => ({ role, content })) };
}

export class ChatError extends Error {
  constructor(message: string, readonly trace?: Trace, readonly reviewSync?: ReviewSync) { super(message); }
}
