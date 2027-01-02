import type { ChatState } from './state';

type Field =
  | 'thinkingLevel'
  | 'interfaceMode'
  | 'pluginSelections'
  | 'deferredToolsAllowed';
type Pending = Partial<Record<Field, () => void>>;
const edits = new WeakMap<() => ChatState, Map<string, Pending>>();

export function beginQueuedHookEdit(
  get: () => ChatState,
  key: string,
  ...fields: Field[]
): () => void {
  const store = edits.get(get) ?? new Map<string, Pending>();
  edits.set(get, store);
  const pending: Pending = store.get(key) ?? {};
  store.set(key, pending);
  const finish = (): void => {
    for (const field of fields) {
      if (pending[field] === finish) delete pending[field];
    }
    if (store.get(key) === pending && !Object.keys(pending).length)
      store.delete(key);
  };
  for (const field of fields) pending[field] = finish;
  return finish;
}

export function pendingQueuedHookEdits(
  get: () => ChatState,
  key: string,
): Pending | undefined {
  return edits.get(get)?.get(key);
}
