/** @jest-environment jsdom */
import '../../../cloud-chats/__tests__/jsdom-globals';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Descendant } from 'slate';
import { Editor, Element as SlateElement, Transforms } from 'slate';
import { HistoryEditor } from 'slate-history';
import type { ClaudeModSurfaceEvent } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildEditorValueFromMessage,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import type { FileReferenceElement } from '@canopy/ui-rich/types';
import {
  createDesktopCanopyClient,
  createDesktopCapabilities,
} from '@/client/ipc-canopy-client';
import {
  flushPendingChatDraftWrites,
  readStoredTabDraft,
} from '@/lib/chatDraftStorage';
import { createEmptyTab, emptyWorktreeChat } from '@/stores/chat/tab-utils';
import { useChatStore } from '@/stores/chatStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { ChatInput } from '../ChatInput';
import { toActiveComposerView } from '../types';

// When main withdraws a Claude Mod's fill, the desktop composer takes the
// fill back only while its undo or redo history still holds the fill's own
// step. In every other state it leaves every draft as it is, so a withdrawal
// never overwrites text the person typed. The rows mount the real desktop
// composer (ChatInput) with the real chat store and its draft save
// (localStorage, with its queued write), and send the fill and the
// withdrawal as main does: as Mod surface pushes to the composer's answerer.
// The Mod surface channel at the client edge is the only behavioral double.

const PROJECT = 'project-mods';
const WORKTREE = 'worktree-mods';

const text = (value: Descendant[]): string => serializeEditorValue(value).text;

/** Lets React, Slate and the answerer's one-task wait end their work. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await act(
      (): Promise<void> =>
        new Promise((resolve): void => {
          setTimeout(resolve, 0);
        }),
    );
  }
}

/**
 * Holds the queued draft write (its 500 ms timer) for rule P: only setTimeout
 * and clearTimeout are faked, so no queued write can store a draft until the
 * row lets the clock go. React, Slate and the microtasks run as before.
 */
function holdQueuedDraftWrites(): void {
  jest.useFakeTimers({
    doNotFake: [
      'Date',
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
    ],
  });
}

/** Runs the held zero-delay timers, then goes back to the real clock. */
async function releaseQueuedDraftWrites(): Promise<void> {
  await act(async (): Promise<void> => {
    await Promise.resolve();
  });
  act((): void => {
    jest.advanceTimersByTime(0);
  });
  jest.useRealTimers();
  await settle();
}

// React's act() expects a test to say that it runs in an act environment.
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

// jsdom gaps the composer meets at mount, stubbed as the registered
// cloud-task-cowork-page.test.tsx golden stubs them (:155-190, copied):
// an observer never fires, as main never answers.
class InertObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): [] {
    return [];
  }
}
Object.defineProperty(globalThis, 'ResizeObserver', { value: InertObserver });
Object.defineProperty(globalThis, 'IntersectionObserver', {
  value: InertObserver,
});
// jsdom has no font loading, which a file tile waits on to fit its name.
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    value: { ready: Promise.resolve() },
  });
// jsdom's Blob has no arrayBuffer, which the renderer reads an attachment with.
if (typeof Blob.prototype.arrayBuffer !== 'function')
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    value(this: Blob): Promise<ArrayBuffer> {
      return new Promise((resolve, reject): void => {
        const reader = new FileReader();
        reader.onload = (): void => {
          if (reader.result instanceof ArrayBuffer) resolve(reader.result);
          else reject(new Error('not read as bytes'));
        };
        reader.onerror = (): void => reject(new Error('not read'));
        reader.readAsArrayBuffer(this);
      });
    },
  });
// xterm probes a canvas when the terminal package loads.
Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  value: (): null => null,
});

/**
 * Main is absent here, so it never answers a bridge call: the call returns a
 * pending promise that never settles. It is callable too, as the unsubscribe
 * that an event subscription returns. Its other fields are undefined.
 */
function mainNeverAnswers(): unknown {
  const pending = new Promise<never>((): void => undefined);
  return Object.assign((): void => undefined, {
    then: pending.then.bind(pending),
    catch: pending.catch.bind(pending),
    finally: pending.finally.bind(pending),
  });
}

/**
 * A window bridge namespace: each member is a call that main never answers,
 * or a nested namespace. A call returns `mainNeverAnswers()`, never a
 * namespace, so no bridge value leaks into the app's state.
 */
function silentBridge(): unknown {
  return new Proxy((): unknown => mainNeverAnswers(), {
    get(_target, key): unknown {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      return silentBridge();
    },
  });
}

for (const bridge of [
  'agents',
  'api',
  'appErrors',
  'bundles',
  'canopyClientTransport',
  'collections',
  'electron',
  'installedItems',
  'invocableInventory',
  'mcpServers',
  'pipelines',
  'plugins',
  'skillShareNudge',
  'skillSuggestions',
  'skills',
]) {
  Object.defineProperty(window, bridge, {
    value: silentBridge(),
    writable: true,
  });
}

/** The Slate editor behind a composer's editable, as its typing reaches it. */
function composerEditorOf(node: HTMLElement): Editor {
  const key = Object.keys(node).find((name): boolean =>
    name.startsWith('__reactFiber$'),
  );
  let fiber: unknown = key === undefined ? null : Reflect.get(node, key);
  while (fiber !== null && fiber !== undefined) {
    const props: unknown = Reflect.get(Object(fiber), 'memoizedProps');
    const editor: unknown =
      typeof props === 'object' && props !== null
        ? Reflect.get(props, 'editor')
        : undefined;
    if (Editor.isEditor(editor)) return editor;
    fiber = Reflect.get(Object(fiber), 'return');
  }
  throw new Error('No editor.');
}

/** The editor's undo and redo steps, as slate-history keeps them. */
function historyOf(editor: Editor): {
  readonly undos: readonly unknown[];
  readonly redos: readonly unknown[];
} {
  if (!HistoryEditor.isHistoryEditor(editor)) {
    throw new Error('The composer editor keeps no history.');
  }
  return editor.history;
}

interface World {
  readonly editor: () => Editor;
  readonly fill: (requestId: string, fillText: string) => Promise<void>;
  readonly withdraw: (requestId: string) => Promise<void>;
  readonly withdrawNow: (requestId: string) => void;
  readonly typeAtEnd: (typed: string) => Promise<void>;
  readonly typeOwnStep: (typed: string) => Promise<void>;
  readonly restartShowing: (tabId: 'tab-a' | 'tab-b') => Promise<void>;
  readonly switchTo: (tabId: 'tab-a' | 'tab-b') => Promise<void>;
  readonly unmount: () => Promise<void>;
  readonly newerComposerTypes: (typed: string) => Promise<void>;
  readonly joinFillWithReference: (displayPath: string) => void;
  readonly storedNow: (tabId: string) => string;
  readonly restartPoint: (tabId: string) => string;
}

let root: Root;
let container: HTMLElement;

async function world(): Promise<World> {
  // Each world has its own client, so its Mod surface store starts empty.
  const desktop = createDesktopCanopyClient(
    createDesktopCapabilities('darwin', {}, {}),
  );
  const pushes = new Set<(event: ClaudeModSurfaceEvent) => void>();
  const answers: unknown[] = [];
  // The Mod surface channel at the client edge: main's pushes come from the
  // test, and the composer's commands are recorded. Everything else is the
  // real desktop client.
  const client = new Proxy(desktop, {
    get(target, property, receiver): unknown {
      if (property === 'subscribe') {
        return (
          name: string,
          listener: (event: ClaudeModSurfaceEvent) => void,
        ): unknown => {
          if (name !== 'claudeMods.surface') {
            return Reflect.apply(
              Reflect.get(target, property, receiver),
              target,
              [name, listener],
            );
          }
          pushes.add(listener);
          return (): void => {
            pushes.delete(listener);
          };
        };
      }
      if (property === 'command') {
        return (name: string, input: unknown): unknown => {
          if (name !== 'claudeMods.surfaceCommand') {
            return Reflect.apply(
              Reflect.get(target, property, receiver),
              target,
              [name, input],
            );
          }
          answers.push(input);
          return Promise.resolve(undefined);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const tabA = { ...createEmptyTab(), id: 'tab-a', title: 'A' };
  const tabB = { ...createEmptyTab(), id: 'tab-b', title: 'B' };
  useChatStore.setState(
    (state): Partial<typeof state> => ({
      worktreeChats: {
        ...state.worktreeChats,
        [`${PROJECT}/${WORKTREE}`]: {
          ...emptyWorktreeChat(),
          tabs: [tabA, tabB],
          activeTabId: 'tab-a',
          lastActiveEditableChatId: 'tab-a',
        },
      },
    }),
  );
  const store = useChatStore.getState();
  store.saveTabDraft('tab-a', buildEditorValueFromMessage('draft a', []));
  store.saveTabDraft('tab-b', buildEditorValueFromMessage('draft b', []));
  const views = {
    'tab-a': toActiveComposerView(tabA),
    'tab-b': toActiveComposerView(tabB),
  };
  let current: 'tab-a' | 'tab-b' = 'tab-a';
  const composer = (shown: boolean): ReactElement =>
    createElement(CanopyClientProvider, {
      client,
      children: shown
        ? createElement(ChatInput, {
            tab: views[current],
            targetOverride: {
              projectId: PROJECT,
              worktreeId: WORKTREE,
              chatId: current,
            },
            nativeSessionComposer: true,
          })
        : null,
    });
  const editable = (): HTMLElement => {
    const node = container.querySelector<HTMLElement>(
      '[data-chat-composer-root] [contenteditable="true"]',
    );
    if (node === null) throw new Error('No composer.');
    return node;
  };
  // jsdom lays nothing out: the shown composer gets one client rect, as a
  // window that shows it does.
  const shownOnScreen = (): void => {
    const composerRoot = container.querySelector('[data-chat-composer-root]');
    if (composerRoot === null) throw new Error('No composer root.');
    Object.defineProperty(composerRoot, 'getClientRects', {
      configurable: true,
      value: (): { readonly length: number } => ({ length: 1 }),
    });
  };
  const render = async (shown: boolean): Promise<void> => {
    act((): void => {
      root.render(composer(shown));
    });
    await settle();
    if (shown) shownOnScreen();
  };
  const dispatch = (requestId: string, fillText: string | null): void => {
    const event: ClaudeModSurfaceEvent = {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      chatId: 'tab-a',
      occurredAt: new Date().toISOString(),
      push:
        fillText === null
          ? { kind: 'composer-withdraw', requestId }
          : {
              kind: 'composer-request',
              requestId,
              request: { kind: 'fill', text: fillText, mode: 'append' },
              expiresAt: Date.now() + 60_000,
            },
    };
    act((): void => {
      for (const listener of pushes) listener(event);
    });
  };
  const push = async (
    requestId: string,
    fillText: string | null,
  ): Promise<void> => {
    dispatch(requestId, fillText);
    await settle();
  };
  const stored = (tabId: string): string => {
    const draft = readStoredTabDraft(tabId);
    return draft.kind === 'draft' ? text(draft.content) : '';
  };
  await render(true);
  return {
    editor: (): Editor => composerEditorOf(editable()),
    fill: async (requestId, fillText): Promise<void> => {
      await push(requestId, fillText);
      // The answerer told main that the fill landed.
      const landed = answers.some((answer): boolean => {
        const json = JSON.stringify(answer);
        return (
          json.includes(`"requestId":"${requestId}"`) &&
          json.includes('"filled":true')
        );
      });
      if (!landed) throw new Error(`The fill ${requestId} did not land.`);
    },
    withdraw: (requestId): Promise<void> => push(requestId, null),
    // The withdrawal arrives; the row reads the drafts before any timer runs.
    withdrawNow: (requestId): void => {
      dispatch(requestId, null);
    },
    // The person types at the end of the shown draft.
    typeAtEnd: async (typed): Promise<void> => {
      const editor = composerEditorOf(editable());
      act((): void => {
        Transforms.insertText(editor, typed, { at: Editor.end(editor, []) });
      });
      await settle();
    },
    // The person types at the end, as an undo step of its own.
    typeOwnStep: async (typed): Promise<void> => {
      const editor = composerEditorOf(editable());
      act((): void => {
        HistoryEditor.withNewBatch(editor, (): void => {
          Transforms.insertText(editor, typed, { at: Editor.end(editor, []) });
        });
      });
      await settle();
    },
    // The tab change saves the outgoing tab and restores the incoming one;
    // a restore clears the undo history.
    switchTo: async (tabId): Promise<void> => {
      current = tabId;
      await render(true);
    },
    // The composer unmounts (as when a file tab becomes active) and saves
    // its draft.
    unmount: (): Promise<void> => render(false),
    // A new composer for the same tab shows its saved draft and the person
    // types: the store queues the write.
    newerComposerTypes: async (typed): Promise<void> => {
      await render(true);
      const newer = composerEditorOf(editable());
      act((): void => {
        Transforms.insertText(newer, typed, {
          at: { path: [0, 0], offset: 0 },
        });
      });
      await settle();
    },
    // The person picks the file the fill named from the composer's + menu:
    // its text becomes a file reference with the same display path, in the
    // fill's own undo step, so the draft serializes to the same text.
    joinFillWithReference: (displayPath): void => {
      const editor = composerEditorOf(editable());
      const [line] = buildEditorValueFromMessage(`see ${displayPath}`, [
        { displayPath, absolutePath: `fixture/${displayPath}`, textStart: 4 },
      ]);
      const pill =
        line !== undefined && SlateElement.isElement(line)
          ? line.children.find(
              (child): child is FileReferenceElement =>
                SlateElement.isElement(child) &&
                child.type === 'file-reference',
            )
          : undefined;
      if (pill === undefined) throw new Error('no file reference built');
      const end = text(editor.children).length;
      act((): void => {
        HistoryEditor.withMerging(editor, (): void => {
          Transforms.delete(editor, {
            at: {
              anchor: { path: [0, 0], offset: end - displayPath.length },
              focus: { path: [0, 0], offset: end },
            },
          });
          Transforms.insertNodes(editor, pill, {
            at: { path: [0, 0], offset: end - displayPath.length },
          });
        });
      });
    },
    // What the draft storage holds now, before a queued write runs.
    storedNow: (tabId): string => stored(tabId),
    // A restart reads the stored drafts after the queued writes ran.
    restartPoint: (tabId): string => {
      flushPendingChatDraftWrites();
      return stored(tabId);
    },
    // A restart: the composer goes, the queued writes run, the chat store
    // starts again with no draft in memory (its initial state), and a fresh
    // composer shows the chat, so its draft comes from storage alone.
    restartShowing: async (tabId): Promise<void> => {
      await render(false);
      flushPendingChatDraftWrites();
      useChatStore.setState({ tabDrafts: {} });
      current = tabId;
      await render(true);
    },
  };
}

beforeEach((): void => {
  localStorage.clear();
  useChatStore.setState({ tabDrafts: {} });
  useFeatureFlagsStore.setState({
    isEnabled: (key): boolean =>
      key === CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key ||
      key === CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async (): Promise<void> => {
  // A row that failed while it held the clock must not hold it here.
  jest.useRealTimers();
  act((): void => {
    root.unmount();
  });
  container.remove();
  await settle();
});

describe('a withdrawn Mod fill comes back out only through the live history', (): void => {
  it('takes the fill back as one undo and saves the draft at once', async (): Promise<void> => {
    const w = await world();
    await w.fill('r1', ' MARKER-FILL');
    expect(w.restartPoint('tab-a')).toBe('draft a MARKER-FILL');
    holdQueuedDraftWrites();
    w.withdrawNow('r1');
    expect(w.storedNow('tab-a')).toBe('draft a');
    await releaseQueuedDraftWrites();
    expect(text(w.editor().children)).toBe('draft a');
    expect(historyOf(w.editor()).redos).toHaveLength(0);
  });

  it('takes back a fill the person undid, leaving no redo of it', async (): Promise<void> => {
    const w = await world();
    await w.typeOwnStep(' OLDER');
    await w.fill('r1', ' MARKER-FILL');
    await w.typeOwnStep(' NEWER');
    expect(w.restartPoint('tab-a')).toBe('draft a OLDER MARKER-FILL NEWER');
    const editor = w.editor();
    holdQueuedDraftWrites();
    act((): void => {
      if (!HistoryEditor.isHistoryEditor(editor)) return;
      HistoryEditor.undo(editor);
      HistoryEditor.undo(editor);
      HistoryEditor.undo(editor);
    });
    expect(text(w.editor().children)).toBe('draft a');
    expect(w.storedNow('tab-a')).toBe('draft a OLDER MARKER-FILL NEWER');
    w.withdrawNow('r1');
    expect(w.storedNow('tab-a')).toBe('draft a');
    await releaseQueuedDraftWrites();
    act((): void => {
      if (HistoryEditor.isHistoryEditor(editor)) HistoryEditor.redo(editor);
    });
    expect(text(w.editor().children)).toBe('draft a OLDER');
    act((): void => {
      if (HistoryEditor.isHistoryEditor(editor)) HistoryEditor.redo(editor);
    });
    expect(text(w.editor().children)).toBe('draft a OLDER');
  });

  it('leaves the draft as it is once a tab change cleared the history', async (): Promise<void> => {
    const w = await world();
    await w.fill('r1', ' MARKER-FILL');
    await w.switchTo('tab-b');
    await w.switchTo('tab-a');
    await w.withdraw('r1');
    expect(text(w.editor().children)).toBe('draft a MARKER-FILL');
    expect(w.restartPoint('tab-a')).toBe('draft a MARKER-FILL');
  });

  it('leaves the draft and a newer edit as they are after the composer unmounted', async (): Promise<void> => {
    const w = await world();
    await w.fill('r1', ' MARKER-FILL');
    await w.unmount();
    await w.newerComposerTypes('MARKER-PERSON ');
    await w.withdraw('r1');
    expect(w.restartPoint('tab-a')).toBe('MARKER-PERSON draft a MARKER-FILL');
  });

  it("leaves the draft as it is when the person's change joined the fill's step", async (): Promise<void> => {
    const w = await world();
    await w.fill('r1', ' see MARKER-B.ts');
    const depth = historyOf(w.editor()).undos.length;
    w.joinFillWithReference('MARKER-B.ts');
    expect(historyOf(w.editor()).undos).toHaveLength(depth);
    await w.withdraw('r1');
    expect(text(w.editor().children)).toBe('draft a see MARKER-B.ts');
    expect(JSON.stringify(w.editor().children)).toContain(
      '"displayPath":"MARKER-B.ts"',
    );
  });

  it("keeps each chat's own draft across a tab switch and a restart", async (): Promise<void> => {
    const w = await world();
    expect(text(w.editor().children)).toBe('draft a');
    await w.typeAtEnd(' EDIT-A');
    await w.switchTo('tab-b');
    expect(text(w.editor().children)).toBe('draft b');
    await w.typeAtEnd(' EDIT-B');
    await w.switchTo('tab-a');
    expect(text(w.editor().children)).toBe('draft a EDIT-A');
    expect(w.restartPoint('tab-a')).toBe('draft a EDIT-A');
    expect(w.restartPoint('tab-b')).toBe('draft b EDIT-B');
    await w.restartShowing('tab-a');
    expect(text(w.editor().children)).toBe('draft a EDIT-A');
    await w.restartShowing('tab-b');
    expect(text(w.editor().children)).toBe('draft b EDIT-B');
  });
});
