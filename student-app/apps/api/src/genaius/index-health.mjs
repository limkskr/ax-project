import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultIndex = fileURLToPath(new URL('../../data/genaius/index/', import.meta.url));
const digest = /^[a-f0-9]{64}$/;
const artifacts = ['passages.json', 'lexical.json', 'lane-1.f32', 'lane-2.f32'];

export async function indexLocation() {
  const base = resolve(process.env.GENAIUS_INDEX_DIR || defaultIndex);
  const generation = process.env.GENAIUS_INDEX_GENERATION ||
    JSON.parse(await readFile(join(base, 'current.json'), 'utf8')).generation;
  if (typeof generation !== 'string' || !digest.test(generation)) throw new Error('Invalid GenAIus index generation');
  return { generation, folder: join(base, generation) };
}

export async function checkedManifest(folder, generation) {
  const bytes = await readFile(join(folder, 'manifest.json'));
  if (createHash('sha256').update(bytes).digest('hex') !== generation) throw new Error('GenAIus manifest hash mismatch');
  const { metadata, files } = JSON.parse(bytes);
  if (metadata?.format !== 1 || !digest.test(metadata.sourceRevision) ||
      !Number.isSafeInteger(metadata.corpusCount) || metadata.corpusCount < 1 ||
      !Array.isArray(metadata.models) || metadata.models.length !== 2 ||
      metadata.models.some((m, i) => m.lane !== i + 1 || typeof m.id !== 'string' || !m.id ||
        typeof m.revision !== 'string' || !m.revision || !Number.isSafeInteger(m.dimension) || m.dimension < 1) ||
      artifacts.some(name => !Number.isSafeInteger(files?.[name]?.bytes) || files[name].bytes < 1 ||
        !digest.test(files[name].sha256))) throw new Error('Invalid GenAIus manifest schema');
  if (metadata.models.some(m => files[`lane-${m.lane}.f32`].bytes !== metadata.corpusCount * m.dimension * 4)) {
    throw new Error('GenAIus index matrix dimensions do not match its corpus');
  }
  return { metadata, files };
}

/** Verify publishing metadata and artifact sizes. No inference or model initialization. */
export async function indexReadiness() {
  try {
    const { generation, folder } = await indexLocation();
    const { metadata, files } = await checkedManifest(folder, generation);
    const entries = await Promise.all(artifacts.map(name => stat(join(folder, name))));
    if (entries.some((entry, i) => !entry.isFile() || entry.size !== files[artifacts[i]].bytes)) return { ready: false };
    const { sourceRevision, corpusCount, noticeCount, partCount, batchId, collectedAt } = metadata;
    const models = metadata.models.map(({ id, revision, lane, dimension }) => ({ id, revision, lane, dimension }));
    return { ready: true, generation, sourceRevision, corpusCount, noticeCount, partCount, models, batchId, collectedAt,
      check: 'manifest_sha256_and_artifact_sizes' };
  } catch { return { ready: false }; }
}
