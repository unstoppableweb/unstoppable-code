import type { PairedTerminalClient } from './paired-terminal-client';

type PairedTaskScope = {
  readonly projectId: string;
  readonly worktreeId: string;
};

/** What terminal panels show: paired task lists, and paired terminals. */
const lists = new Map<string, { scope: PairedTaskScope; count: number }>();
const terminals = new Map<string, { count: number }>();
let bound: PairedTerminalClient | null = null;

/**
 * The window's paired client reads what terminal panels show now and from
 * now on (CAN-7779): a rebind's new client picks up the shown ones. Returns
 * the unbind.
 */
export function bindPairedTerminalViews(
  client: PairedTerminalClient,
): () => void {
  bound = client;
  for (const { scope } of lists.values()) client.setListVisible(scope, true);
  for (const id of terminals.keys()) client.setVisible(id, true);
  return (): void => {
    if (bound === client) bound = null;
  };
}

/** Counts one more view of `key`; `toggle` runs on the first and the last. */
function show<V extends { count: number }>(
  views: Map<string, V>,
  key: string,
  view: V,
  toggle: (shown: boolean) => void,
): () => void {
  const entry = views.get(key) ?? view;
  views.set(key, entry);
  if ((entry.count += 1) === 1) toggle(true);
  let hidden = false;
  return (): void => {
    if (hidden) return;
    hidden = true;
    if ((entry.count -= 1) > 0) return;
    views.delete(key);
    toggle(false);
  };
}

/** A paired task's terminal panel is shown: its list is read. Returns the hide. */
export const showPairedTaskList = (scope: PairedTaskScope): (() => void) =>
  show(
    lists,
    `${scope.projectId}/${scope.worktreeId}`,
    { scope, count: 0 },
    (on) => bound?.setListVisible(scope, on),
  );

/** A paired terminal's pane is shown: its output is read. Returns the hide. */
export const showPairedTerminal = (terminalId: string): (() => void) =>
  show(terminals, terminalId, { count: 0 }, (on) =>
    bound?.setVisible(terminalId, on),
  );
