import type { AnswerSource } from '../domain/types';

export type Trace = {
  id: string; pipeline: 'genaius'; question: string;
  privateFieldsRedacted?: boolean;
  status: 'completed' | 'failed'; elapsedMs: number;
  steps: { id: string; status: 'completed' | 'failed' | 'skipped'; elapsedMs: number | null; model?: string; prompt?: unknown; settings?: unknown; input?: unknown; output?: unknown; error?: string }[];
};
export function isTrace(value: unknown): value is Trace {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<Trace>;
  return v.pipeline === 'genaius' && typeof v.id === 'string' && typeof v.question === 'string' &&
    (v.status === 'completed' || v.status === 'failed') && typeof v.elapsedMs === 'number' && Array.isArray(v.steps);
}
export type Script = { id: string; label: string; turns: {id: string; question: string}[] };
export type CompletedTurn = {id: string; question: string; answer: string; model: string; elapsedMs: number; trace: Trace; sources?: AnswerSource[]; reviewSync?: {status:string}};
export type TurnFailure = {id: string; question: string; error: string; elapsedMs: number; trace?: Trace};
export type ConversationResult = {id: string; turns: CompletedTurn[]; failure?: TurnFailure};
export type DialogueRun = {schemaVersion: 1; benchmarkId: string; runId: string; startedAt: string; historyMode: 'actual-assistant'; conversations: ConversationResult[]};
