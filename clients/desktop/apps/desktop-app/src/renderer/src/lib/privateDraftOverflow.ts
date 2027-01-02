import { z } from 'zod';

const DATABASE = 'canopy-private-chat-drafts';
const STORE = 'copies';

const RecordsSchema = z.array(z.object({ key: z.string(), raw: z.string() }));
export type OverflowRecord = z.infer<typeof RecordsSchema>[number];

let opened: Promise<IDBDatabase> | undefined;

export const hasOverflowStorage = (): boolean =>
  typeof indexedDB !== 'undefined';

function openDatabase(): Promise<IDBDatabase> {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = (): void => {
      request.result.createObjectStore(STORE, { keyPath: 'key' });
    };
    request.onsuccess = (): void => {
      request.result.onclose = (): void => {
        opened = undefined;
      };
      resolve(request.result);
    };
    request.onerror = (): void => {
      opened = undefined;
      reject(request.error ?? new Error('Draft storage did not open.'));
    };
  });
  return opened;
}

async function run<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const change = database.transaction(STORE, mode, { durability: 'strict' });
    const request = work(change.objectStore(STORE));
    change.oncomplete = (): void => resolve(request.result);
    change.onabort = (): void =>
      reject(change.error ?? new Error('Draft storage did not answer.'));
  });
}

export async function putOverflow(record: OverflowRecord): Promise<void> {
  await run('readwrite', (store) => store.put(record));
}

export async function deleteOverflow(key: string): Promise<void> {
  await run('readwrite', (store) => store.delete(key));
}

export async function readOverflow(): Promise<readonly OverflowRecord[]> {
  return RecordsSchema.parse(
    await run<unknown[]>('readonly', (store) => store.getAll()),
  );
}
