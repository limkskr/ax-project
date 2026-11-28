import { roomEvaluations } from '../storage/epoch';

let pending: Promise<IDBDatabase> | undefined;
function db() {
  return pending ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(roomEvaluations, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('records');
    request.onsuccess = () => {
      const connection = request.result;
      connection.onversionchange = () => { connection.close(); pending = undefined; };
      resolve(connection);
    };
    request.onerror = () => reject(request.error);
  }).catch(e => { pending = undefined; throw e; });
}
export async function readRecord<T>(key: string): Promise<T | null> {
  const connection = await db();
  return new Promise((resolve, reject) => {
    const request = connection.transaction('records').objectStore('records').get(key);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}
export async function writeRecord(key: string, value: unknown): Promise<void> {
  const connection = await db();
  return new Promise((resolve, reject) => {
    const tx = connection.transaction('records', 'readwrite');
    tx.objectStore('records').put(value, key);
    tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

export async function removeTraces(ids: string[]): Promise<void> {
  const connection = await db();
  return new Promise((resolve, reject) => {
    const tx = connection.transaction('records', 'readwrite');
    const records = tx.objectStore('records');
    for (const id of ids) records.delete('trace/' + id);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
