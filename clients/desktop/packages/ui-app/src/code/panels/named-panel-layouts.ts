interface LayoutEntry {
  readonly id: string;
  readonly name: string;
  readonly layout: unknown;
}

export interface NamedPanelLayouts {
  readonly selection: {
    readonly read: () => string | null;
    readonly set: (id: string | null) => void;
  };
  readonly list: () => readonly { id: string; name: string }[];
  readonly rememberDefault: (id: string) => void;
  readonly matchDefault: (
    matches: (layout: unknown) => boolean,
  ) => string | null;
  add(name: string, layout: unknown): 'saved' | 'duplicate' | 'failed';
  readonly rename: (
    id: string,
    name: string,
  ) => 'saved' | 'duplicate' | 'failed';
  load(id: string): unknown;
  readonly remove: (id: string) => boolean;
}

function isEntry(value: unknown): value is LayoutEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'layout' in value
  );
}

export function createNamedPanelLayouts(
  key: string,
  storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  worktreeKey?: string,
): NamedPanelLayouts {
  const selectionKey =
    key + ':selected' + (worktreeKey ? ':' + worktreeKey : '');
  const selection = {
    read(): string | null {
      try {
        return storage()?.getItem(selectionKey) ?? null;
      } catch {
        return null;
      }
    },
    set(id: string | null): void {
      try {
        if (id === null) storage()?.removeItem(selectionKey);
        else storage()?.setItem(selectionKey, id);
      } catch {}
    },
  };
  function read(): LayoutEntry[] {
    const store = storage();
    if (!store) throw new Error('Layout storage unavailable');
    const raw = store.getItem(key);
    if (raw === null) return [];
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || !entries.every(isEntry)) {
      throw new Error('Invalid saved layouts');
    }
    return entries;
  }
  function write(entries: readonly LayoutEntry[]): boolean {
    const store = storage();
    if (!store) return false;
    store.setItem(key, JSON.stringify(entries));
    return true;
  }
  function nameTaken(
    entries: readonly LayoutEntry[],
    title: string,
    exceptId?: string,
  ): boolean {
    return entries.some(
      (entry) =>
        entry.id !== exceptId &&
        entry.name.toLowerCase() === title.toLowerCase(),
    );
  }
  return {
    selection,
    list: () => read().map(({ id, name }) => ({ id, name })),
    rememberDefault(id) {
      try {
        storage()?.setItem(key + ':default', id);
      } catch {}
    },
    matchDefault(matches) {
      const entries = read();
      const preferred = storage()?.getItem(key + ':default');
      const chosen = entries.find((entry) => entry.id === preferred);
      if (chosen && matches(chosen.layout)) return chosen.id;
      const candidates = entries.filter((entry) => matches(entry.layout));
      return candidates.length === 1 ? candidates[0].id : null;
    },
    add(name, layout) {
      const title = name.trim();
      if (!title || !layout) return 'failed';
      const entries = read();
      if (nameTaken(entries, title)) return 'duplicate';
      const entry = { id: crypto.randomUUID(), name: title, layout };
      if (!write([...entries, entry])) return 'failed';
      selection.set(entry.id);
      return 'saved';
    },
    load: (id) => read().find((entry) => entry.id === id)?.layout,
    rename(id, name) {
      const title = name.trim();
      const entries = read();
      const entry = entries.find((item) => item.id === id);
      if (!title || !entry) return 'failed';
      if (entry.name === title) return 'saved';
      if (nameTaken(entries, title, id)) return 'duplicate';
      const next = entries.map((item) =>
        item.id === id ? { ...item, name: title } : item,
      );
      return write(next) ? 'saved' : 'failed';
    },
    remove(id) {
      const entries = read();
      const next = entries.filter((entry) => entry.id !== id);
      if (next.length === entries.length || !write(next)) return false;
      if (selection.read() === id) selection.set(null);
      return true;
    },
  };
}
