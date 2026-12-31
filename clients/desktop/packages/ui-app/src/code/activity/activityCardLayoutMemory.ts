const STORAGE_KEY = 'canopy.activityCard.layout.v2';

const MAX_REMEMBERED_TASKS = 200;

export interface RememberedRows {
  readonly keys: readonly string[];
  readonly values: Readonly<Record<string, string>>;
}

interface StoredLayouts {
  readonly tasks: Readonly<Record<string, RememberedRows>>;
  readonly kinds: Readonly<Record<string, readonly string[]>>;
}

const EMPTY: StoredLayouts = { tasks: {}, kinds: {} };

function keyList(value: unknown): readonly string[] | null {
  return Array.isArray(value)
    ? value.filter((key): key is string => typeof key === 'string')
    : null;
}

function keyLists(value: unknown): Record<string, readonly string[]> {
  if (typeof value !== 'object' || value === null) return {};
  const lists: Record<string, readonly string[]> = {};
  for (const [name, entry] of Object.entries(value)) {
    const list = keyList(entry);
    if (list) lists[name] = list;
  }
  return lists;
}

function textValues(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {};
  const values: Record<string, string> = {};
  for (const [key, text] of Object.entries(value)) {
    if (typeof text === 'string') values[key] = text;
  }
  return values;
}

function rowsByTask(value: unknown): Record<string, RememberedRows> {
  if (typeof value !== 'object' || value === null) return {};
  const tasks: Record<string, RememberedRows> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const keys = keyList(Reflect.get(entry, 'keys'));
    if (keys) {
      tasks[name] = { keys, values: textValues(Reflect.get(entry, 'values')) };
    }
  }
  return tasks;
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

let cache: StoredLayouts | null = null;

function readAll(): StoredLayouts {
  if (cache) return cache;
  let parsed: unknown = null;
  try {
    const raw = storage()?.getItem(STORAGE_KEY) ?? null;
    parsed = raw === null ? null : JSON.parse(raw);
  } catch {
    parsed = null;
  }
  cache =
    typeof parsed === 'object' && parsed !== null
      ? {
          tasks: rowsByTask(Reflect.get(parsed, 'tasks')),
          kinds: keyLists(Reflect.get(parsed, 'kinds')),
        }
      : EMPTY;
  return cache;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function sameValues(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => a[key] === b[key])
  );
}

export function rememberedCardLayout(
  taskKey: string,
  kind: string,
): (RememberedRows & { readonly exact: boolean }) | null {
  const stored = readAll();
  const own = stored.tasks[taskKey];
  if (own) return { ...own, exact: true };
  const guess = stored.kinds[kind];
  return guess ? { keys: guess, values: {}, exact: false } : null;
}

export function rememberCardLayout(
  taskKey: string,
  kind: string,
  rows: RememberedRows,
): void {
  const { keys, values } = rows;
  const stored = readAll();
  const own = stored.tasks[taskKey];
  const ofKind = stored.kinds[kind];
  if (
    own &&
    ofKind &&
    sameKeys(own.keys, keys) &&
    sameValues(own.values, values) &&
    sameKeys(ofKind, keys)
  ) {
    return;
  }
  const others: Record<string, RememberedRows> = { ...stored.tasks };
  delete others[taskKey];
  const names = Object.keys(others);
  const kept = names.slice(
    Math.max(0, names.length - (MAX_REMEMBERED_TASKS - 1)),
  );
  const tasks: Record<string, RememberedRows> = {};
  for (const name of kept) {
    const entry = others[name];
    if (entry) tasks[name] = entry;
  }
  tasks[taskKey] = { keys: [...keys], values: { ...values } };
  cache = { tasks, kinds: { ...stored.kinds, [kind]: [...keys] } };
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(cache));
  } catch {}
}
