import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';

export interface RowSelectionRow<Kind extends string> {
  readonly key: string;
  readonly kind: Kind;
  readonly selectable: boolean;
  readonly open?: boolean;
}

export type RowSelectionRows<Kind extends string> = ReadonlyMap<
  string,
  readonly RowSelectionRow<Kind>[]
>;

interface RowSelectionAnchor<Kind extends string> {
  readonly listId: string;
  readonly key: string;
  readonly kind?: Kind;
}

export interface RowSelectionState<Kind extends string> {
  readonly keys: ReadonlySet<string>;
  readonly kind?: Kind;
  readonly anchor?: RowSelectionAnchor<Kind>;
  readonly lead?: string;
  readonly base?: ReadonlySet<string>;
}

export type RowSelectionAction<Kind extends string> =
  | {
      readonly type: 'toggle';
      readonly listId: string;
      readonly key: string;
      readonly kind: Kind;
      readonly openKeys?: ReadonlySet<string>;
    }
  | {
      readonly type: 'selectRange';
      readonly listId: string;
      readonly key: string;
      readonly kind: Kind;
      readonly rows: readonly RowSelectionRow<Kind>[];
    }
  | {
      readonly type: 'anchor';
      readonly listId: string;
      readonly key: string;
      readonly kind: Kind;
      readonly keepKeys?: boolean;
    }
  | {
      readonly type: 'selectAllInList';
      readonly kind: Kind;
      readonly rows: readonly RowSelectionRow<Kind>[];
    }
  | { readonly type: 'clear' }
  | {
      readonly type: 'replace';
      readonly keys: readonly string[];
      readonly kind: Kind | undefined;
      readonly visibleKeys: ReadonlySet<string>;
    }
  | { readonly type: 'prune'; readonly visibleKeys: ReadonlySet<string> };

const EMPTY_ROW_SELECTION: RowSelectionState<never> = { keys: new Set() };

function withKeys<Kind extends string>(
  keys: ReadonlySet<string>,
  kind: Kind | undefined,
  anchor: RowSelectionAnchor<Kind> | undefined,
  range?: { readonly lead: string; readonly base: ReadonlySet<string> },
): RowSelectionState<Kind> {
  const state: RowSelectionState<Kind> =
    keys.size === 0 || kind === undefined ? { keys } : { keys, kind };
  if (anchor === undefined) return state;
  return range === undefined
    ? { ...state, anchor }
    : { ...state, anchor, lead: range.lead, base: range.base };
}

function selectableOfKind<Kind extends string>(
  rows: readonly RowSelectionRow<Kind>[],
  kind: Kind,
): readonly RowSelectionRow<Kind>[] {
  return rows.filter((row) => row.selectable && row.kind === kind);
}

function forKind<Kind extends string>(
  state: RowSelectionState<Kind>,
  kind: Kind,
): RowSelectionState<Kind> {
  return state.kind !== undefined && state.kind !== kind
    ? EMPTY_ROW_SELECTION
    : state;
}

function toggleKey<Kind extends string>(
  state: RowSelectionState<Kind>,
  listId: string,
  key: string,
  kind: Kind,
  openKeys: ReadonlySet<string> | undefined,
): RowSelectionState<Kind> {
  const base = forKind(state, kind);
  const keys = new Set(base.keys);
  const anchor = base.anchor;
  if (
    keys.size === 0 &&
    anchor !== undefined &&
    anchor.listId === listId &&
    anchor.kind === kind &&
    anchor.key !== key &&
    openKeys?.has(anchor.key) === true
  ) {
    keys.add(anchor.key);
  }
  if (keys.has(key)) keys.delete(key);
  else keys.add(key);
  return withKeys(keys, kind, { listId, key }, { lead: key, base: keys });
}

function selectRange<Kind extends string>(
  state: RowSelectionState<Kind>,
  listId: string,
  key: string,
  kind: Kind,
  rows: readonly RowSelectionRow<Kind>[],
): RowSelectionState<Kind> {
  const selectable = selectableOfKind(rows, kind);
  const targetIndex = selectable.findIndex((row) => row.key === key);
  if (targetIndex === -1) return state;
  const base = forKind(state, kind);
  const anchor = base.anchor;
  const anchorIndex =
    anchor?.listId === listId
      ? selectable.findIndex((row) => row.key === anchor.key)
      : -1;
  if (anchor === undefined || anchorIndex === -1) {
    const keys = new Set(base.keys);
    keys.add(key);
    return withKeys(keys, kind, { listId, key }, { lead: key, base: keys });
  }
  const kept = base.base ?? base.keys;
  const listKeys = new Set(rows.map((row) => row.key));
  const keys = new Set([
    ...kept,
    ...[...base.keys].filter((pick) => !listKeys.has(pick)),
  ]);
  const from = Math.min(anchorIndex, targetIndex);
  const to = Math.max(anchorIndex, targetIndex);
  for (const row of selectable.slice(from, to + 1)) keys.add(row.key);
  return withKeys(keys, kind, anchor, { lead: key, base: kept });
}

function anchoredIn<Kind extends string>(
  state: RowSelectionState<Kind>,
  listId: string,
  kind: Kind,
): boolean {
  if (state.anchor?.listId !== listId) return false;
  return (state.kind ?? state.anchor.kind ?? kind) === kind;
}

function selectionStepTarget<Kind extends string>(
  state: RowSelectionState<Kind>,
  listId: string,
  fromKey: string,
  step: 1 | -1,
  rows: readonly RowSelectionRow<Kind>[],
  kind: Kind,
): string | undefined {
  const selectable = selectableOfKind(rows, kind);
  const lead = anchoredIn(state, listId, kind)
    ? (state.lead ?? state.anchor?.key ?? fromKey)
    : fromKey;
  const index = selectable.findIndex((row) => row.key === lead);
  if (index === -1) return undefined;
  const next =
    selectable[Math.max(0, Math.min(selectable.length - 1, index + step))];
  return next?.key;
}

function selectAll<Kind extends string>(
  state: RowSelectionState<Kind>,
  kind: Kind,
  rows: readonly RowSelectionRow<Kind>[],
): RowSelectionState<Kind> {
  const base = forKind(state, kind);
  const keys = new Set(base.keys);
  for (const row of selectableOfKind(rows, kind)) keys.add(row.key);
  if (base === state && keys.size === state.keys.size) return state;
  return withKeys(keys, kind, base.anchor);
}

function prune<Kind extends string>(
  state: RowSelectionState<Kind>,
  visibleKeys: ReadonlySet<string>,
): RowSelectionState<Kind> {
  const keys = new Set([...state.keys].filter((key) => visibleKeys.has(key)));
  const anchor =
    state.anchor !== undefined && visibleKeys.has(state.anchor.key)
      ? state.anchor
      : undefined;
  if (keys.size === state.keys.size && anchor === state.anchor) return state;
  const lead =
    state.lead !== undefined && visibleKeys.has(state.lead)
      ? state.lead
      : anchor?.key;
  const range =
    lead === undefined || state.base === undefined
      ? undefined
      : {
          lead,
          base: new Set([...state.base].filter((key) => visibleKeys.has(key))),
        };
  return withKeys(keys, state.kind, anchor, range);
}

export function rowSelectionReducer<Kind extends string>(
  state: RowSelectionState<Kind>,
  action: RowSelectionAction<Kind>,
): RowSelectionState<Kind> {
  switch (action.type) {
    case 'toggle':
      return toggleKey(
        state,
        action.listId,
        action.key,
        action.kind,
        action.openKeys,
      );
    case 'selectRange':
      return selectRange(
        state,
        action.listId,
        action.key,
        action.kind,
        action.rows,
      );
    case 'anchor':
      if (action.keepKeys === true) {
        const kept = forKind(state, action.kind);
        return withKeys(
          kept.keys,
          kept.keys.size === 0 ? undefined : action.kind,
          { listId: action.listId, key: action.key, kind: action.kind },
          { lead: action.key, base: kept.keys },
        );
      }
      return withKeys(
        state.keys.size === 0 ? state.keys : new Set(),
        undefined,
        {
          listId: action.listId,
          key: action.key,
          kind: action.kind,
        },
      );
    case 'selectAllInList':
      return selectAll(state, action.kind, action.rows);
    case 'clear':
      return state.keys.size === 0 && state.anchor === undefined
        ? state
        : EMPTY_ROW_SELECTION;
    case 'replace':
      return withKeys(
        new Set(action.keys.filter((key) => action.visibleKeys.has(key))),
        action.kind,
        state.anchor,
      );
    case 'prune':
      return prune(state, action.visibleKeys);
  }
}

export interface RowSelection<Kind extends string> {
  readonly keys: ReadonlySet<string>;
  readonly kind: Kind | undefined;
  readonly active: boolean;
  readonly count: number;
  readonly isSelected: (key: string) => boolean;
  readonly toggle: (listId: string, key: string) => void;
  readonly selectRange: (listId: string, key: string) => void;
  readonly selectAllInList: (listId: string) => void;
  readonly anchor: (listId: string, key: string) => void;
  readonly extend: (
    listId: string,
    key: string,
    step: 1 | -1,
  ) => string | undefined;
  readonly clear: () => void;
  readonly replace: (keys: readonly string[]) => void;
}

export function useRowSelection<Kind extends string>(
  rows: RowSelectionRows<Kind>,
  readLiveRows?: () => RowSelectionRows<Kind>,
): RowSelection<Kind> {
  const [state, dispatch] = useReducer(
    rowSelectionReducer<Kind>,
    EMPTY_ROW_SELECTION,
  );
  const stateRef = useRef(state);
  stateRef.current = state;

  const { visibleKeys, kindByKey, openKeys } = useMemo(() => {
    const keys = new Set<string>();
    const kinds = new Map<string, Kind>();
    const open = new Set<string>();
    for (const listRows of rows.values()) {
      for (const row of listRows) {
        kinds.set(row.key, row.kind);
        if (row.selectable) keys.add(row.key);
        if (row.open === true) open.add(row.key);
      }
    }
    return { visibleKeys: keys, kindByKey: kinds, openKeys: open };
  }, [rows]);

  useEffect(() => {
    dispatch({ type: 'prune', visibleKeys });
  }, [visibleKeys]);

  const rowsFor = useCallback(
    (listId: string): readonly RowSelectionRow<Kind>[] =>
      rows.get(listId) ?? [],
    [rows],
  );
  const readOpenKeys = useCallback((): ReadonlySet<string> => {
    if (readLiveRows === undefined) return openKeys;
    const open = new Set<string>();
    for (const listRows of readLiveRows().values()) {
      for (const row of listRows) {
        if (row.open === true && kindByKey.has(row.key)) open.add(row.key);
      }
    }
    return open;
  }, [readLiveRows, openKeys, kindByKey]);
  const keysRef = useRef(state.keys);
  keysRef.current = state.keys;
  const seedOpenRangeAnchor = useCallback(
    (listId: string, kind: Kind): void => {
      const current = stateRef.current;
      if (current.anchor !== undefined || current.keys.size > 0) return;
      const openKeysNow = readOpenKeys();
      const open = rowsFor(listId).find(
        (row) =>
          openKeysNow.has(row.key) && row.selectable && row.kind === kind,
      );
      if (open !== undefined) {
        dispatch({ type: 'anchor', listId, key: open.key, kind });
      }
    },
    [rowsFor, readOpenKeys],
  );
  const toggle = useCallback(
    (listId: string, key: string): void => {
      if (!keysRef.current.has(key) && !visibleKeys.has(key)) return;
      const kind = kindByKey.get(key);
      if (kind === undefined) return;
      dispatch({
        type: 'toggle',
        listId,
        key,
        kind,
        openKeys: readOpenKeys(),
      });
    },
    [visibleKeys, kindByKey, readOpenKeys],
  );
  const selectRangeTo = useCallback(
    (listId: string, key: string): void => {
      const kind = kindByKey.get(key);
      if (kind === undefined) return;
      seedOpenRangeAnchor(listId, kind);
      dispatch({
        type: 'selectRange',
        listId,
        key,
        kind,
        rows: rowsFor(listId),
      });
    },
    [kindByKey, rowsFor, seedOpenRangeAnchor],
  );
  const selectAllInList = useCallback(
    (listId: string): void => {
      const listRows = rowsFor(listId);
      const kind = listRows.find((row) => row.selectable)?.kind;
      if (kind === undefined) return;
      dispatch({ type: 'selectAllInList', kind, rows: listRows });
    },
    [rowsFor],
  );
  const anchor = useCallback(
    (listId: string, key: string): void => {
      const kind = kindByKey.get(key);
      if (kind === undefined) return;
      dispatch({ type: 'anchor', listId, key, kind });
    },
    [kindByKey],
  );
  const extend = useCallback(
    (listId: string, key: string, step: 1 | -1): string | undefined => {
      const kind = kindByKey.get(key);
      if (kind === undefined) return undefined;
      const listRows = rowsFor(listId);
      const target = selectionStepTarget(
        stateRef.current,
        listId,
        key,
        step,
        listRows,
        kind,
      );
      if (target === undefined) return undefined;
      const current = stateRef.current;
      if (!anchoredIn(current, listId, kind)) {
        dispatch({ type: 'anchor', listId, key, kind, keepKeys: true });
      }
      dispatch({
        type: 'selectRange',
        listId,
        key: target,
        kind,
        rows: listRows,
      });
      return target;
    },
    [kindByKey, rowsFor],
  );
  const clear = useCallback((): void => dispatch({ type: 'clear' }), []);
  const visibleKeysRef = useRef(visibleKeys);
  visibleKeysRef.current = visibleKeys;
  const kindByKeyRef = useRef(kindByKey);
  kindByKeyRef.current = kindByKey;
  const replace = useCallback((keys: readonly string[]): void => {
    const first = keys.find((key) => kindByKeyRef.current.has(key));
    const kind =
      first === undefined ? undefined : kindByKeyRef.current.get(first);
    dispatch({
      type: 'replace',
      keys: keys.filter((key) => kindByKeyRef.current.get(key) === kind),
      kind,
      visibleKeys: visibleKeysRef.current,
    });
  }, []);

  return useMemo(
    () => ({
      keys: state.keys,
      kind: state.kind,
      active: state.keys.size > 0,
      count: state.keys.size,
      isSelected: (key: string): boolean => state.keys.has(key),
      toggle,
      selectRange: selectRangeTo,
      selectAllInList,
      anchor,
      extend,
      clear,
      replace,
    }),
    [
      anchor,
      extend,
      state.keys,
      state.kind,
      toggle,
      selectRangeTo,
      selectAllInList,
      clear,
      replace,
    ],
  );
}
