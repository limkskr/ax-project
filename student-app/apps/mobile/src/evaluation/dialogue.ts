import type { ChatRequest, ChatTransport } from '../domain/chat';
import { ChatError } from '../domain/chat';
import type { CompletedTurn, ConversationResult, DialogueRun, Script } from './types';

export function newRun(benchmarkId: string): DialogueRun {
  const startedAt = new Date().toISOString();
  return {schemaVersion: 1, benchmarkId, runId: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12), startedAt, historyMode: 'actual-assistant', conversations: []};
}
export function withConversation(run: DialogueRun, conversation: ConversationResult): DialogueRun {
  return {...run, conversations: [...run.conversations.filter(c => c.id !== conversation.id), conversation]};
}
export async function runNext(script: Script, completed: CompletedTurn[], profile: ChatRequest['academicContext'], professorId: string, send: ChatTransport, run?: Pick<DialogueRun,'runId'|'benchmarkId'|'startedAt'>): Promise<CompletedTurn> {
  const question = script.turns[completed.length];
  if (!question || completed.some((t, i) => t.id !== script.turns[i].id || t.question !== script.turns[i].question)) throw new ChatError('이 공지의 질문 순서와 실행 기록이 일치하지 않아요.');
  const messages: ChatRequest['messages'] = [];
  for (const t of completed) messages.push({role: 'user', content: t.question}, {role: 'assistant', content: t.answer});
  messages.push({role: 'user', content: question.question});
  const start = performance.now();
  const result = await send({professorId, academicContext: {grade: profile.grade, unitId: profile.unitId, programId: profile.programId}, messages, pipeline: 'genaius',
    ...(run ? {evaluation:{benchmarkId:run.benchmarkId, runId:run.runId, startedAt:run.startedAt, conversationId:script.id, turnId:question.id}} : {})});
  if (!result.trace || result.trace.status !== 'completed' || result.trace.question !== question.question) throw new ChatError('서버가 이 질문의 GenAIus 실행 기록을 반환하지 않았어요. API 버전을 확인해 주세요.');
  return {...question, answer: result.reply, model: result.model, elapsedMs: Math.round(performance.now() - start), trace: result.trace, sources: result.sources, ...(result.reviewSync ? {reviewSync:result.reviewSync} : {})};
}
