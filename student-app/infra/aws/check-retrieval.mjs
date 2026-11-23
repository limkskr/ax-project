import assert from 'node:assert/strict';
import { bm25, closeRetrievalWorker, denseRank, getPassage, loadIndex } from '../../apps/api/src/genaius/retrieval.mjs';

const index = await loadIndex();
const query = '겨울방학 계절수업에서 수강료를 언제 납부하나요?';
const candidates = bm25(index, [query]).map(row => row.id);
try {
  for (const lane of [1, 2]) {
    const ranked = await denseRank(index, lane, query, candidates);
    assert.equal(getPassage(index, ranked[0].id).articleId, '581004');
  }
  console.log(`Verified both embedding lanes and ${index.passages.length} passages (${index.generation})`);
} finally {
  closeRetrievalWorker();
}
