import { openDatabaseAsync } from 'expo-sqlite';
import { roomEvaluations } from '../storage/epoch';

let pending: ReturnType<typeof openDatabaseAsync> | undefined;
async function db() {
  return pending ??= (async () => {
    const connection = await openDatabaseAsync(roomEvaluations + '.db');
    await connection.execAsync('CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    return connection;
  })().catch(e => { pending = undefined; throw e; });
}
export async function readRecord<T>(key: string): Promise<T | null> {
  const row = await (await db()).getFirstAsync<{value: string}>('SELECT value FROM records WHERE key = ?', key);
  return row ? JSON.parse(row.value) : null;
}
export async function writeRecord(key: string, value: unknown) {
  await (await db()).runAsync('INSERT INTO records VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
}

export async function removeTraces(ids: string[]): Promise<void> {
  const connection = await db();
  await connection.withTransactionAsync(async () => {
    for (const id of ids) await connection.runAsync('DELETE FROM records WHERE key = ?', 'trace/' + id);
  });
}
