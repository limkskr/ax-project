import type { ConversationResult, DialogueRun, Script } from './types';
import {newRun} from './dialogue';
import {readRecord, writeRecord} from './store';

export type RunHeader = Pick<DialogueRun, 'runId' | 'startedAt'>;
export async function listRuns(contextKey: string): Promise<RunHeader[]> { return await readRecord<RunHeader[]>(contextKey) ?? []; }
export async function startRun(contextKey: string, benchmarkId: string) {
  const run = newRun(benchmarkId);
  const history = [{runId: run.runId, startedAt: run.startedAt}, ...await listRuns(contextKey)];
  await writeRecord(contextKey, history);
  return run;
}
export async function readRun(header: RunHeader, benchmarkId: string, scripts: Script[]): Promise<DialogueRun> {
  const rows = await Promise.all(scripts.map(s => readRecord<ConversationResult>(header.runId + '/' + s.id)));
  return {schemaVersion:1, benchmarkId, historyMode:'actual-assistant', ...header, conversations: rows.filter((r): r is ConversationResult => r !== null)};
}
export const saveConversation = (runId: string, row: ConversationResult) => writeRecord(runId + '/' + row.id, row);
