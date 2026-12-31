import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { Terminal, type IDisposable } from '@xterm/xterm';
import { isShortcutEvent } from '../../find/shortcut-target';
import { findEditableSafePanelShortcut } from '../panels/panel-commands';
import {
  createTerminalHostContainer,
  TERMINAL_GEOMETRY_OPTIONS,
} from './terminal-geometry';

import { TERMINAL_THEME } from './terminal-theme';
import {
  notifyTerminalInput,
  useTerminalInputFailures,
} from './terminal-input';
export { TERMINAL_BG_COLOR, TERMINAL_THEME } from './terminal-theme';
export const TERMINAL_FIND_DECORATIONS = {
  matchBackground: '#56361b',
  matchOverviewRuler: '#56361b',
  activeMatchBackground: '#975b25',
  activeMatchBorder: '#e28530',
  activeMatchColorOverviewRuler: '#975b25',
} satisfies NonNullable<ISearchOptions['decorations']>;
const TERMINAL_ESCAPE = '\u001b';
const TERMINAL_CARRIAGE_RETURN = '\r';

export interface TerminalInstanceEntry {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  findShortcutClaimed: boolean;
  disposed: boolean;
  container: HTMLDivElement;
  lastReplayedSeq: number;
  pendingReplayWrites: number;
  repaint: Promise<void> | null;
  attached: boolean;
  heldHistory: 'unknown' | 'partial' | 'complete';
  inputDisposable: IDisposable | null;
  outputDisposable: IDisposable | null;
}

const instances = new Map<string, TerminalInstanceEntry>();

export function getOrCreateInstance(terminalId: string): TerminalInstanceEntry {
  const existing = instances.get(terminalId);
  if (existing) {
    return existing;
  }

  const container = createTerminalHostContainer(document);

  const term = new Terminal({
    ...TERMINAL_GEOMETRY_OPTIONS,
    cursorBlink: true,
    allowProposedApi: true,
    theme: { ...TERMINAL_THEME },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon();
  term.loadAddon(search);

  const entry: TerminalInstanceEntry = {
    term,
    fit,
    search,
    findShortcutClaimed: false,
    disposed: false,
    container,
    lastReplayedSeq: -1,
    pendingReplayWrites: 0,
    repaint: null,
    attached: false,
    heldHistory: 'unknown',
    inputDisposable: null,
    outputDisposable: null,
  };

  term.attachCustomKeyEventHandler((event: KeyboardEvent): boolean => {
    if (entry.findShortcutClaimed && isShortcutEvent(event, 'f')) {
      return false;
    }
    if (findEditableSafePanelShortcut(event) !== undefined) {
      return false;
    }
    const isShiftEnter =
      event.key === 'Enter' &&
      event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey;
    if (!isShiftEnter || event.type !== 'keydown') {
      return true;
    }

    event.preventDefault();
    if (!term.options.disableStdin) notifyTerminalInput(terminalId);
    term.input(`${TERMINAL_ESCAPE}${TERMINAL_CARRIAGE_RETURN}`);
    return false;
  });

  instances.set(terminalId, entry);
  return entry;
}

export function peekInstance(
  terminalId: string,
): TerminalInstanceEntry | undefined {
  return instances.get(terminalId);
}

export function disposeInstance(terminalId: string): void {
  const entry = instances.get(terminalId);
  if (!entry) {
    return;
  }
  entry.disposed = true;
  try {
    entry.outputDisposable?.dispose();
    entry.inputDisposable?.dispose();
    entry.term.dispose();
  } catch {}
  instances.delete(terminalId);
  if (useTerminalInputFailures.getState()[terminalId])
    useTerminalInputFailures.setState({ [terminalId]: false });
}
