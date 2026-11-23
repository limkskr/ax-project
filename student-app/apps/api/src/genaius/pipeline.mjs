import { PublicError } from '../errors.mjs';
import { abstained, checkedRank, fuse, groundedAnswer, judgments, lexicalQueries, textField } from './evidence.mjs';
import { modelJson, modelSettings } from './model.mjs';
import { prompts } from './prompts.mjs';
import { archiveRun, beginRun } from './trace.mjs';
import { privateHistory, reviewSecrets } from './privacy.mjs';
export { privateHistory } from './privacy.mjs';

const lexicalLimit = 2000;
const rrfK = 60;
const judgeLimit = 20;
const batchSize = 4;
const answerLimit = 10;

const promptDetails = (config, id, input) => ({ prompt: prompts[id], settings: modelSettings(config, id), input });
const modelPassage = ({ ref, title, location, text }) => ({ ref, title, location, text });
const inBatches = rows => Array.from({ length: Math.ceil(rows.length / batchSize) }, (_, i) => rows.slice(i * batchSize, (i + 1) * batchSize));

export async function runGenaius(config, history, { fetchImpl = fetch, retrieval, signal: clientSignal, archiveDirectory, onProgress } = {}) {
  const timeout = config.genaiusTimeoutMs ?? 300000;
  const deadline = performance.now() + timeout;
  const signals = [AbortSignal.timeout(timeout)];
  if (clientSignal) signals.push(clientSignal);
  const signal = AbortSignal.any(signals);
  const cleaned = privateHistory(history, reviewSecrets(config));
  const messages = cleaned.messages;
  const { trace, stage, finish, skip, stageActivity } = beginRun(messages, signal, onProgress);
  const llm = { config, fetchImpl, signal, deadline, onActivity: stageActivity };
  trace.privateFieldsRedacted = cleaned.redacted;
  const conversation = { question: trace.question, history: messages.slice(0, -1) };
  const rewrite = (id, validate, field) => stage(id, promptDetails(config, id, conversation), async step => {
    const result = await modelJson(llm, step, conversation, validate);
    step.output = { [field]: result };
    return result;
  });
  try {
    const queries = await rewrite('lexical', lexicalQueries, 'queries');
    const hypothetical = await rewrite('hyde', value => textField(value, 'passage'), 'passage');
    const semanticQuery = await rewrite('semantic', value => textField(value, 'query'), 'query');

    let engine, index;
    const paths = await stage('bm25', { input: { queries, hypothetical }, settings: { limitPerPath: lexicalLimit } }, async step => {
      engine = retrieval ?? await import('./retrieval.mjs');
      index = await engine.loadIndex();
      Object.assign(step.settings, index.metadata?.bm25);
      trace.corpus = { count: index.corpusCount ?? index.passages.length, generation: index.generation,
        sourceRevision: index.sourceRevision ?? index.metadata?.sourceRevision, batchId: index.metadata?.batchId,
        noticeCount: index.metadata?.noticeCount, partCount: index.metadata?.partCount, collectedAt: index.metadata?.collectedAt };
      const lexical = checkedRank(engine.bm25(index, queries, lexicalLimit));
      const hyde = checkedRank(engine.bm25(index, [hypothetical], lexicalLimit));
      step.output = { lexical, hyde, lexicalCount: lexical.length, hydeCount: hyde.length };
      return { lexical, hyde };
    });
    const ids = await stage('union', { input: { lexicalIds: paths.lexical.map(row => row.id), hydeIds: paths.hyde.map(row => row.id) },
      settings: { deduplicateBy: 'passage_id' } }, step => {
      const lexicalIds = new Set(step.input.lexicalIds);
      const hydeOnlyIds = step.input.hydeIds.filter(id => !lexicalIds.has(id));
      const merged = [...lexicalIds, ...hydeOnlyIds];
      trace.passages = Object.fromEntries(merged.map(id => {
        const p = engine.getPassage(index, id);
        if (!p || !p.text || !p.partId || !p.blockId || !p.fetchedAt)
          throw new PublicError(503, 'GENAIUS_INDEX', '검색 색인의 원문 문단을 읽을 수 없어요.');
        return [id, { partId: p.partId, blockId: p.blockId, blockIds: p.blockIds, articleId: p.articleId,
          fileName: p.fileName || null, title: p.title, location: p.location, url: p.url, text: p.text,
          articleUrl: p.articleUrl, originalSha256: p.originalSha256, sourceCells: p.sourceCells,
          publishedAt: p.publishedAt, fetchedAt: p.fetchedAt }];
      }));
      step.output = { count: merged.length, ids: merged, overlap: paths.hyde.length - hydeOnlyIds.length, hydeOnlyIds };
      return merged;
    });
    let result, answerModel;
    if (ids.length) {
      const idSet = new Set(ids);
      const dense = await Promise.allSettled([1, 2].map(lane => {
        const model = index.metadata?.models?.find(row => row.lane === lane);
        return stage('dense' + lane, { model: model?.id, input: { query: semanticQuery, ids },
          settings: { ...model, scope: 'bm25_union' } }, async step => {
          const onPhase = onProgress && (phase => stageActivity(step, { phase }));
          const ranked = checkedRank(await engine.denseRank(index, lane, semanticQuery, ids, { signal, onPhase }), idSet);
          step.output = { count: ranked.length, ranking: ranked };
          return ranked;
        });
      }));
      for (const outcome of dense) if (outcome.status === 'rejected') throw outcome.reason;
      const [first, second] = dense.map(outcome => outcome.value);
      const candidates = await stage('rrf', { input: { dense1: first.map(r => r.id), dense2: second.map(r => r.id) },
        settings: { k: rrfK, limit: judgeLimit, formula: '1/(k+rank1) + 1/(k+rank2)', rankBase: 1, tieBreak: 'passage_id_ascending' } }, step => {
        const ranking = fuse(first, second, rrfK);
        const top = ranking.slice(0, judgeLimit).map(row => {
          const p = engine.getPassage(index, row.id);
          return { ...p, attachments: index.attachments?.get(p.articleId) ?? [], ref: 'P' + row.rank, rank: row.rank };
        });
        step.output = { ranking, selected: top.map(({ id, rank, ref }) => ({ id, rank, ref })), firstExcluded: ranking[judgeLimit] ?? null };
        return top;
      });
      const groups = inBatches(candidates);
      const inputs = groups.map(group => ({ ...conversation, semanticQuery, passages: group.map(modelPassage) }));
      const judgeDetails = promptDetails(config, 'judge', { batches: inputs });
      Object.assign(judgeDetails.settings, { batchSize, batchCount: groups.length, acceptedScores: [2, 1], limit: answerLimit, sort: ['score_desc', 'confidence_desc', 'rrf_rank_asc'] });
      const selected = await stage('judge', judgeDetails, async step => {
        const ratings = [];
        step.output = { judgments: ratings, selected: [] };
        for (const [i, group] of groups.entries()) {
          const batch = await modelJson(llm, step, inputs[i], value => judgments(value, group), i + 1);
          ratings.push(...batch);
        }
        const best = ratings.filter(row => row.score > 0)
          .sort((a, b) => b.score - a.score || b.confidence - a.confidence || a.rrfRank - b.rrfRank).slice(0, answerLimit);
        step.output.selected = best.map(({ ref, id, score, confidence }) => ({ ref, id, score, confidence }));
        const byId = new Map(candidates.map(row => [row.id, row]));
        return best.map(row => ({ ...byId.get(row.id), ...row }));
      });
      if (selected.length) {
        const input = { ...conversation, semanticQuery, passages: selected.map(p => ({ ...modelPassage(p), relevance: p.label })) };
        const details = promptDetails(config, 'answer', input);
        Object.assign(details.settings, { maxWords: 150, citationCheck: 'selected_passage_and_exact_normalized_quote' });
        result = await stage('answer', details, async step => {
          const answer = await modelJson(llm, step, input, value => groundedAnswer(value, selected));
          step.output = answer;
          answerModel = step.model ?? step.settings.requestedModel;
          return answer;
        });
      }
    }
    if (!result) {
      if (!ids.length) skip(['dense1', 'dense2', 'rrf', 'judge'], '전달된 검색 후보가 없습니다.');
      result = await stage('answer', { input: { selected: [] }, settings: { policy: 'abstain_without_evidence' } }, step => {
        const answer = abstained(ids.length ? 'no_relevant_evidence' : 'no_lexical_candidates');
        step.output = answer;
        return answer;
      });
      answerModel = 'genaius-evidence-policy';
    }
    finish();
    await archiveRun(archiveDirectory, trace);
    return { reply: result.reply, model: answerModel, sources: result.sources, search: result.search, trace };
  } catch (error) {
    finish(error);
    await archiveRun(archiveDirectory, trace);
    const safe = error instanceof PublicError ? error : new PublicError(500, 'GENAIUS_ERROR', 'GenAIus 실행을 완료하지 못했어요.');
    safe.trace = trace;
    throw safe;
  }
}
