import { mkdtempSync, mkdirSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversation } from '../domain/rooms';
import { readPersistedSession } from '../domain/session';

const disk = vi.hoisted(() => ({ root: '', db: '', cache: '', failOnce: '', handles: new Set<DatabaseSync>() }));
vi.mock('expo-sqlite', () => ({
  get defaultDatabaseDirectory() { return disk.db; },
  openDatabaseAsync: async (name: string) => {
    const db = new DatabaseSync(join(disk.db, name));
    disk.handles.add(db);
    return {
      execAsync: async (sql: string) => db.exec(sql),
      getFirstAsync: async (sql: string) => db.prepare(sql).get(),
      runAsync: async (sql: string, text: string) => db.prepare(sql).run(text),
      closeAsync: async () => { db.close(); disk.handles.delete(db); },
    };
  },
  deleteDatabaseAsync: async (name: string) => {
    if (name === disk.failOnce) { disk.failOnce = ''; throw Error('temporary file lock'); }
    rmSync(join(disk.db, name));
  },
}));
vi.mock('expo-file-system', () => {
  class File {
    path: string;
    constructor(dir: string, file: string) { this.path = join(dir.startsWith('file:') ? fileURLToPath(dir) : dir, file); }
    get name() { return basename(this.path); }
    get exists() { return existsSync(this.path); }
    delete() { rmSync(this.path); }
  }
  return { File, Paths: { cache: { list: () => readdirSync(disk.cache).map(file => new File(disk.cache, file)) } } };
});

const profile = { name: '금오인', studentNumber: '20265555', grade: '2', unitId: 'computing', programId: 'ai' };
beforeEach(() => {
  vi.resetModules();
  disk.root = mkdtempSync(join(tmpdir(), 'kit-room-epoch-'));
  disk.db = join(disk.root, 'SQLite');
  disk.cache = join(disk.root, 'cache');
  disk.failOnce = '';
  mkdirSync(disk.db); mkdirSync(disk.cache);
});
afterEach(() => {
  for (const db of disk.handles) db.close();
  disk.handles.clear();
  rmSync(disk.root, { recursive: true, force: true });
});

describe('native room storage cutover', () => {
  it('deletes the old databases, journals, and app-generated cache exports; retries after interruption and retains new rooms', async () => {
    const old = new DatabaseSync(join(disk.db, 'kit-professor-ai.db'));
    old.exec('CREATE TABLE app_session (id INTEGER PRIMARY KEY, payload TEXT)');
    old.prepare('INSERT INTO app_session VALUES (1, ?)').run(JSON.stringify({
      version: 2, userId: 'student', profile, professorIds: ['computer-011'], lastProfessorId: 'ai-001',
      conversations: [{ id: 'old-room', professorId: 'ai-001', messages: ['obsolete transcript'] }],
    }));
    old.close();
    const legacyTraces = 'kit-rag-evaluations.db';
    for (const suffix of ['', '-journal', '-wal', '-shm']) writeFileSync(join(disk.db, legacyTraces + suffix), 'obsolete trace');
    const traceExport = 'genaius-' + crypto.randomUUID() + '.json';
    const runExport = 'genaius-mssvz52o-qgprec3.json';
    for (const name of [traceExport, runExport, 'genaius-settings.json', 'unrelated.json']) writeFileSync(join(disk.cache, name), '{}');
    disk.failOnce = legacyTraces;
    const { repository } = await import('./repository');
    await expect(repository.read()).rejects.toThrow('temporary file lock');
    expect(existsSync(join(disk.db, 'kit-professor-ai.db'))).toBe(false);
    expect(existsSync(join(disk.db, legacyTraces))).toBe(true);
    const restored = readPersistedSession(await repository.read())!;
    expect(restored).toMatchObject({ profile, userId: 'student', professorIds: ['computer-011', 'ai-001'],
      lastProfessorId: 'ai-001', lastRoomId: null, conversations: [] });
    expect(readdirSync(disk.db)).toEqual(['kit-professor-ai-v2.db']);
    expect(readdirSync(disk.cache).sort()).toEqual(['genaius-settings.json', 'unrelated.json']);
    const current = createConversation(restored, 'ai-001');
    current.conversations[0].messages.push({ id: 'new', role: 'user', content: '신규 질문', createdAt: 1, status: 'failed' });
    await repository.write(current);
    writeFileSync(join(disk.db, 'kit-rag-evaluations-v2.db'), 'new room trace');
    writeFileSync(join(disk.cache, traceExport), '{}');
    vi.resetModules();
    const restarted = await import('./repository');
    expect(readPersistedSession(await restarted.repository.read())).toEqual(current);
    expect(existsSync(join(disk.db, 'kit-rag-evaluations-v2.db'))).toBe(true);
    expect(existsSync(join(disk.cache, traceExport))).toBe(true);
  });
});
