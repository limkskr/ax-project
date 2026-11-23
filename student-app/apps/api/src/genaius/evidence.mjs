import { PublicError } from '../errors.mjs';
import { invalidOutput } from './model.mjs';
import { abstention } from './prompts.mjs';

const nonempty = value => typeof value === 'string' && !!value.trim();
const normalizeQuote = text => text.normalize('NFC').replace(/\s+/gu, ' ').trim();

export function lexicalQueries(value, previousQueries = []) {
  const queries = value?.queries;
  if (!Array.isArray(queries)) invalidOutput('queries 필드를 문자열 배열로 작성해 주세요.');
  const seen = new Set();
  const unique = [];
  for (const query of [...previousQueries, ...queries.filter(nonempty)]) {
    const text = query.trim();
    const key = text.normalize('NFC').replace(/\s+/gu, ' ').toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(text);
    }
  }
  if (unique.length < 10) {
    const error = new PublicError(502, 'GENAIUS_MODEL_FORMAT', `유효한 검색어가 ${unique.length}개입니다. 서로 다른 검색어 ${10 - unique.length}개가 더 필요합니다.`);
    error.partialQueries = unique;
    throw error;
  }
  return unique.slice(0, 10);
}

export function textField(value, name) {
  if (!nonempty(value?.[name])) invalidOutput('모델이 요청한 검색 문장을 반환하지 않았어요.');
  return value[name].trim();
}

export function judgments(value, batch) {
  const rows = value?.judgments;
  if (!Array.isArray(rows) || rows.length !== batch.length) invalidOutput('일부 검색 문단의 관련성 판정이 누락되었어요.');
  const byRef = new Map(rows.map(row => [row?.ref, row]));
  return batch.map(({ ref, id, rank }) => {
    const row = byRef.get(ref);
    if (!row || ![0, 1, 2].includes(row.score) || !Number.isFinite(row.confidence)
      || row.confidence < 0 || row.confidence > 1 || !nonempty(row.reason))
      invalidOutput('관련성 판정의 문단 ID, 점수 또는 신뢰도를 확인할 수 없어요.');
    return { ref, id, rrfRank: rank, score: row.score, confidence: row.confidence, reason: row.reason.trim(),
      label: ['not_relevant', 'partially_relevant', 'highly_relevant'][row.score] };
  });
}

export function checkedRank(rows, expectedIds) {
  if (!Array.isArray(rows) || rows.some(row => !nonempty(row?.id) || !Number.isFinite(row.score))
    || new Set(rows.map(row => row.id)).size !== rows.length
    || (expectedIds && (rows.length !== expectedIds.size || rows.some(row => !expectedIds.has(row.id)))))
    throw new PublicError(503, 'GENAIUS_RANK', '검색기가 반환한 후보 ID 또는 점수를 확인하지 못했어요.');
  return rows.map(({ id, score }, i) => ({ rank: i + 1, id, score }));
}

export function fuse(first, second, k) {
  const secondRanks = new Map(second.map(row => [row.id, row.rank]));
  return first.map(({ id, rank: rank1 }) => {
    const rank2 = secondRanks.get(id);
    return { id, rank1, rank2, score: 1 / (k + rank1) + 1 / (k + rank2) };
  }).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((row, i) => ({ ...row, rank: i + 1 }));
}

function citationError() {
  throw new PublicError(502, 'GENAIUS_CITATION', '답변 문장의 인용을 선택된 원문 문단에서 확인하지 못했어요.');
}

export const abstained = why => ({ reply: abstention, sources: [], search: { status: 'not_found', sourceCount: 0, notices: [] },
  outcome: 'abstained', reason: why, claims: [] });

export function groundedAnswer(value, selected) {
  if (typeof value?.abstain !== 'boolean' || !Array.isArray(value.claims))
    invalidOutput('모델의 답변과 근거 형식을 읽지 못했어요.');
  if (value.abstain) {
    if (value.claims.length) invalidOutput('모델이 유보와 실제 답변을 함께 반환했어요.');
    return abstained('insufficient_evidence');
  }
  if (!value.claims.length || value.claims.some(claim => !nonempty(claim?.text) || !Array.isArray(claim?.citations)
      || !claim.citations.length)) invalidOutput('답변의 각 문장에 필요한 근거가 누락되었어요.');
  if (value.claims.map(claim => claim.text.trim()).join(' ').split(/\s+/u).length > 150)
    invalidOutput('답변이 150어절 제한을 초과했어요.');
  const passages = new Map(selected.map(p => [p.ref, p]));
  const byId = new Map();
  const claims = value.claims.map(claim => {
    const numbers = new Set();
    const citations = claim.citations.map(citation => {
      const p = passages.get(citation?.ref);
      if (!p || !nonempty(citation?.quote)) citationError();
      const quote = normalizeQuote(citation.quote);
      if (!normalizeQuote(p.text).includes(quote)) citationError();
      let source = byId.get(p.id);
      if (!source) {
        source = { id: p.id, number: byId.size + 1, sourceId: p.partId, title: p.title, url: p.url,
          scope: 'common', category: '학사안내', programIds: [], publishedAt: p.publishedAt || null,
          fetchedAt: p.fetchedAt, stale: false, limitations: [p.location], articleId: p.articleId, partId: p.partId,
          blockId: p.blockId, blockIds: p.blockIds, fileName: p.fileName || null, location: p.location, quotes: [],
          articleUrl: p.articleUrl, attachments: p.attachments ?? [], originalSha256: p.originalSha256, sourceCells: p.sourceCells };
        byId.set(p.id, source);
      }
      numbers.add(source.number);
      if (!source.quotes.includes(quote)) source.quotes.push(quote);
      return { number: source.number, ref: citation.ref, id: p.id, quote };
    });
    return { text: claim.text.trim(), citations, rendered: claim.text.trim() + ' ' + [...numbers].map(n => '[' + n + ']').join('') };
  });
  const sources = [...byId.values()];
  return { reply: claims.map(c => c.rendered).join('\n'), sources, claims, outcome: 'answered',
    search: { status: 'grounded', sourceCount: sources.length, notices: [] } };
}
