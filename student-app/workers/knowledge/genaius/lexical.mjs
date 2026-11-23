import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const bm25Settings = {
  k1: 1.2,
  b: 0.75,
  tokenizer: 'NFKC lowercase Unicode words plus within-word Hangul syllable bigrams for words longer than two syllables',
  aggregation: 'Unique terms across all rewrites in this branch; summed BM25 score per passage',
  input: 'Notice title, attachment filename if present, passage text',
  tieBreak: 'Ascending frozen corpus order',
  maxPerBranch: 2000,
};

export function tokenize(value) {
  const words = value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = [];
  for (const word of words) {
    terms.push(word);
    for (const run of word.match(/[가-힣]{3,}/gu) ?? []) {
      for (let i = 1; i < run.length; i += 1) terms.push(run.slice(i - 1, i + 1));
    }
  }
  return terms;
}

export function createLexicalIndex(passages) {
  const postings = Object.create(null);
  const lengths = [];
  for (const [row, p] of passages.entries()) {
    const terms = tokenize([p.title, p.fileName, p.text].filter(Boolean).join('\n'));
    const frequency = new Map();
    for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    for (const [term, count] of frequency) (postings[term] ??= []).push([row, count]);
    lengths.push(terms.length);
  }
  return { settings: bm25Settings, lengths, postings,
    averageLength: lengths.reduce((total, n) => total + n, 0) / lengths.length };
}

export function lexicalSearch(index, queries, limit) {
  if (!Array.isArray(queries) || queries.some(query => typeof query !== 'string')) {
    throw new TypeError('BM25 queries must be an array of strings');
  }
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid BM25 result limit');
  const { lengths, averageLength, postings, settings } = index;
  const scores = new Map();
  for (const term of new Set(queries.flatMap(tokenize))) {
    if (!Object.hasOwn(postings, term)) continue;
    const rows = postings[term];
    const idf = Math.log1p((lengths.length - rows.length + .5) / (rows.length + .5));
    for (const [row, frequency] of rows) {
      const norm = settings.k1 * (1 - settings.b + settings.b * lengths[row] / averageLength);
      scores.set(row, (scores.get(row) ?? 0) + idf * frequency * (settings.k1 + 1) / (frequency + norm));
    }
  }
  return [...scores].sort(([i, a], [j, b]) => b - a || i - j).slice(0, Math.min(limit, settings.maxPerBranch));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const passages = JSON.parse(await readFile(process.argv[2], 'utf8'));
  await writeFile(process.argv[3], JSON.stringify(createLexicalIndex(passages)), { flag: 'wx', mode: 0o600 });
}
