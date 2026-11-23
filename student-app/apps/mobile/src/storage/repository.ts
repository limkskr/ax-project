import { File, Paths } from 'expo-file-system';
import { defaultDatabaseDirectory, deleteDatabaseAsync, openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import { profileFromOldStorage } from '../domain/session';
import type { SessionData } from '../domain/types';
import { oldEvaluations } from './epoch';

const oldSession = 'kit-professor-ai.db';
const roomSession = 'kit-professor-ai-v2.db';
const upsert = 'INSERT INTO app_session (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload';
const cacheExport = /^genaius-(?:[a-z0-9]{7,11}-[a-z0-9]{1,12}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/i;
let pending: Promise<SQLiteDatabase> | undefined;

function databaseFile(name: string) {
  const directory = defaultDatabaseDirectory.startsWith('/') ? 'file://' + defaultDatabaseDirectory : defaultDatabaseDirectory;
  return new File(directory, name);
}

async function readPayload(db: SQLiteDatabase) {
  const row = await db.getFirstAsync<{ payload: string }>('SELECT payload FROM app_session WHERE id = 1');
  return row?.payload ?? null;
}

async function readLegacyProfile() {
  if (!databaseFile(oldSession).exists) return null;
  const old = await openDatabaseAsync(oldSession);
  try {
    const table = await old.getFirstAsync("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_session'");
    return table ? await readPayload(old) : null;
  } finally { await old.closeAsync(); }
}

async function deleteOldDatabase(name: string) {
  if (databaseFile(name).exists) await deleteDatabaseAsync(name);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const file = databaseFile(name + suffix);
    if (file.exists) file.delete();
  }
}

async function openSessionDatabase() {
  const db = await openDatabaseAsync(roomSession);
  try {
    await db.execAsync('CREATE TABLE IF NOT EXISTS app_session (id INTEGER PRIMARY KEY CHECK(id = 1), payload TEXT NOT NULL)');
    const epoch = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    if (epoch?.user_version !== 2) {
      // Save the profile before deleting its old database. Until the marker commits, cleanup is retryable.
      if (await readPayload(db) === null) {
        const profile = profileFromOldStorage(await readLegacyProfile());
        await db.runAsync(upsert, JSON.stringify(profile));
      }
      await deleteOldDatabase(oldSession);
      await deleteOldDatabase(oldEvaluations + '.db');
      for (const item of Paths.cache.list()) {
        if (item instanceof File && cacheExport.test(item.name)) item.delete();
      }
      await db.execAsync('PRAGMA user_version = 2');
    }
    return db;
  } catch (error) {
    await db.closeAsync();
    throw error;
  }
}

function database() {
  return pending ??= openSessionDatabase().catch(error => { pending = undefined; throw error; });
}

export const repository = {
  async read(): Promise<string | null> { return readPayload(await database()); },
  async write(session: SessionData): Promise<void> {
    await (await database()).runAsync(upsert, JSON.stringify(session));
  },
};
