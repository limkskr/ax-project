import { profileFromOldStorage } from '../domain/session';
import type { SessionData } from '../domain/types';
import { LegacyStorageBusy, oldEvaluations } from './epoch';

const oldKey = 'kit-professor-ai-session-v1';
const roomKey = 'kit-professor-ai-session-v2';
const cleanupKey = 'kit-professor-ai-legacy-cleared-v2';

function deleteOldRecords() {
  return new Promise<void>((resolve, reject) => {
    const request = window.indexedDB.deleteDatabase(oldEvaluations);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new LegacyStorageBusy());
  });
}

export const repository = {
  async read(): Promise<string | null> {
    if (typeof window === 'undefined') return null;
    const storage = window.localStorage;
    const legacy = storage.getItem(oldKey);
    if (storage.getItem(roomKey) === null) {
      const profile = JSON.stringify(profileFromOldStorage(legacy));
      // Reclaim the old transcript's quota while keeping the profile safe across a crash.
      if (legacy !== null) storage.setItem(oldKey, profile);
      storage.setItem(roomKey, profile);
    }
    if (storage.getItem(cleanupKey) !== '1' || legacy !== null) {
      storage.removeItem(cleanupKey);
      storage.removeItem(oldKey);
      if (window.indexedDB) {
        await deleteOldRecords();
        storage.setItem(cleanupKey, '1');
      }
    }
    return storage.getItem(roomKey);
  },
  async write(session: SessionData): Promise<void> {
    if (typeof window !== 'undefined') window.localStorage.setItem(roomKey, JSON.stringify(session));
  },
};
