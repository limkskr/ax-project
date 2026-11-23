import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { createReviewSync } from '../src/genaius/review-sync.mjs';
import { privateHistory, reviewSecrets } from '../src/genaius/privacy.mjs';
import { readRun } from '../src/genaius/trace.mjs';

const archiveDefault = fileURLToPath(new URL('../data/genaius/traces/', import.meta.url));

// Local operator import only. Answer text, prompt history, sources, failures and timings come from the server archive.
export async function importReviewedRun(run, config, publisher) {
  if (run?.schemaVersion !== 1 || run.historyMode !== 'actual-assistant' || !Array.isArray(run.conversations))
    throw new Error('앱에서 내보낸 실제 응답 대화 실행 파일을 선택해 주세요.');
  const report = [];
  for (const conversation of run.conversations) {
    if (!Array.isArray(conversation.turns)) throw new Error('공지별 턴 목록을 읽을 수 없어요.');
    const history = [];
    const records = [...conversation.turns, ...(conversation.failure ? [conversation.failure] : [])];
    for (const row of records) {
      const meta = { benchmarkId: run.benchmarkId, runId: run.runId, startedAt: run.startedAt,
        conversationId: conversation.id, turnId: row.id };
      const trace = await readRun(config.genaiusTraceDir || archiveDefault, row.trace?.id);
      const outcome = r => report.push({ conversationId: meta.conversationId, turnId: meta.turnId, ...r });
      if (!trace || trace.id !== row.trace?.id || trace.question !== row.question) {
        outcome({ status: 'not_eligible', reason: 'server_archive_missing_or_mismatched' }); break;
      }
      const messages = [...history, { role: 'user', content: row.question }];
      const lexical = trace.steps?.find(s => s.id === 'lexical');
      const expected = privateHistory(messages.slice(0, -1), reviewSecrets(config)).messages;
      if (lexical?.input?.question !== row.question || JSON.stringify(lexical.input.history) !== JSON.stringify(expected)) {
        outcome({ status: 'not_eligible', reason: 'archive_history_mismatch' }); break;
      }
      let result;
      if (trace.status === 'completed') {
        const stage = trace.steps.find(s => s.id === 'answer');
        const reply = stage?.output?.reply;
        const model = stage?.model ?? stage?.settings?.requestedModel ?? 'genaius-evidence-policy';
        if (typeof reply !== 'string' || reply !== row.answer || model !== row.model) {
          outcome({ status: 'not_eligible', reason: 'archive_answer_mismatch' }); break;
        }
        result = await publisher.record(meta, messages, { trace, reply, model, sources: stage.output.sources });
        history.push(messages.at(-1), { role: 'assistant', content: reply });
      } else {
        const message = trace.steps.find(s => s.status === 'failed')?.error?.message;
        if (trace.status !== 'failed' || typeof message !== 'string' || row !== conversation.failure) {
          outcome({ status: 'not_eligible', reason: 'archive_failure_mismatch' }); break;
        }
        result = await publisher.record(meta, messages, undefined, { trace, message });
      }
      outcome(result);
      if (!['queued', 'already_queued', 'synced'].includes(result.status)) break;
    }
  }
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [command, filename] = process.argv.slice(2);
  const publisher = createReviewSync({ getConfig: loadConfig });
  try {
    if (command === 'import' && filename) {
      const rows = await importReviewedRun(JSON.parse(await readFile(filename, 'utf8')), loadConfig(), publisher);
      console.log(JSON.stringify({ rows }));
      if (rows.some(row => ['not_eligible', 'unavailable'].includes(row.status))) process.exitCode = 2;
    } else if (command !== 'status' && command !== 'drain') {
      throw new Error('사용법: node apps/api/scripts/sync-genaius-review.mjs status | drain | import <실행 JSON>');
    }
    if (command !== 'status') await publisher.drain();
    console.log(JSON.stringify(await publisher.status()));
  } catch (error) {
    console.error(error instanceof SyntaxError ? '실행 JSON을 읽을 수 없어요.' : '검수 대기열 작업을 완료하지 못했어요. 명령과 파일 경로를 확인해 주세요.');
    process.exitCode = 1;
  } finally { await publisher.close(); }
}
