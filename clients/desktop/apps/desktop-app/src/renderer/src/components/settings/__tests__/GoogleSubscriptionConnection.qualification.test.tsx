/** @jest-environment jsdom */
/**
 * The Antigravity Settings row. Not connected, one press connects: it
 * installs the managed Antigravity CLI when there is none, with progress and
 * Cancel, then opens the sign-in; with a copy already installed it opens the
 * sign-in at once. Connected, the row says which CLI is installed (the
 * managed one or the user's own copy) and still offers the managed install
 * over an own copy. Google models are refreshed once the CLI is installed.
 */
import { act, Activity } from 'react';
import type * as ReactModule from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthTerminalExitEvent,
  ModelRegistrySnapshot,
  OllamaState,
} from '@canopy/desktop-shared/types';
import type { AntigravityRuntimeStatus } from '@canopy/desktop-shared/types/antigravity-runtime';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// The sign-in is a terminal in a modal, which jsdom cannot open. The row's
// part is to open it for Antigravity at the right moment.
jest.mock('../AuthLoginModal', () => ({
  AuthLoginModal: ({ provider }: { provider: string }): unknown =>
    jest.requireActual<typeof ReactModule>('react').createElement('div', {
      'data-testid': 'sign-in-surface',
      'data-provider': provider,
    }),
}));

const NOT_INSTALLED: AntigravityRuntimeStatus = {
  supported: true,
  installed: false,
  managed: false,
  version: '1.5.1',
  phase: 'idle',
};
const MANAGED: AntigravityRuntimeStatus = {
  supported: true,
  installed: true,
  managed: true,
  version: '1.5.1',
  executable: '/data/antigravity-runtime/1.5.1/antigravity',
  phase: 'installed',
};

function snapshot(
  modelIds: string[],
  antigravitySignIn?: ModelRegistrySnapshot['antigravitySignIn'],
): ModelRegistrySnapshot {
  return {
    claude: [],
    codex: [],
    ollama: [],
    aliases: {},
    antigravity: modelIds.map((id) => ({
      id,
      rawModelId: id,
      label: id,
      supportedThinkingLevels: [],
    })),
    antigravitySignIn,
  };
}

interface Deferred {
  resolve: (status: AntigravityRuntimeStatus) => void;
}

let root: Root;
let container: HTMLDivElement;
let progress: (status: AntigravityRuntimeStatus) => void = () => undefined;
let pending: Deferred | undefined;
let install: jest.Mock<Promise<AntigravityRuntimeStatus>, [string]>;
let readStatus: jest.Mock<Promise<AntigravityRuntimeStatus>, []>;
let cancel: jest.Mock<Promise<void>, [string]>;
type RegistryRequest = Parameters<Window['api']['getModelRegistry']>[0];
let getModelRegistry: jest.Mock<Promise<unknown>, [RegistryRequest]>;
let savePreferences: jest.Mock<Promise<unknown>, [unknown]>;

function lastConnectId(): string {
  const id = getModelRegistry.mock.lastCall?.[0]?.antigravityConnectId;
  if (!id) throw new Error('Missing Connect request identity');
  return id;
}

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (element) => element.textContent?.trim() === text,
  );
}

function button(text: string): HTMLButtonElement {
  const match = buttonWithText(text);
  if (!match) throw new Error(`Missing button ${text}`);
  return match;
}

/** The not-connected row: the whole row is the press that connects. */
function connectRow(): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    '[data-testid="antigravity-connect"]',
  );
}

function pressConnect(): void {
  const row = connectRow();
  if (!row) throw new Error('Missing the Connect Antigravity row');
  act(() => row.click());
}

/** The providers whose sign-in is open. */
function signInsOpen(): (string | null)[] {
  return Array.from(
    document.querySelectorAll('[data-testid="sign-in-surface"]'),
  ).map((element) => element.getAttribute('data-provider'));
}

const INSTALLS_AND_SIGNS_IN =
  'Installs the Antigravity CLI · Sign in with your personal Google account';
const SIGNS_IN = 'Sign in with your personal Google account';
const OWN_COPY: AntigravityRuntimeStatus = {
  supported: true,
  installed: true,
  managed: false,
  version: '1.5.1',
  executable: '/opt/homebrew/bin/agy',
  phase: 'installed',
};

/** Google models discovered: the row shows as connected. */
async function withGoogleModels(run: () => Promise<void>): Promise<void> {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  act(() => {
    useModelCatalogStore.getState().hydrate(snapshot(['gemini-3-pro']));
  });
  try {
    await run();
  } finally {
    act(() => {
      useModelCatalogStore.getState().hydrate(snapshot([]));
    });
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

async function renderCard(
  status: AntigravityRuntimeStatus,
): Promise<React.JSX.Element> {
  install = jest.fn<Promise<AntigravityRuntimeStatus>, [string]>(
    () =>
      new Promise<AntigravityRuntimeStatus>((resolve) => {
        pending = { resolve };
      }),
  );
  cancel = jest.fn<Promise<void>, [string]>(() => {
    pending?.resolve(NOT_INSTALLED);
    return Promise.resolve();
  });
  readStatus = jest.fn<Promise<AntigravityRuntimeStatus>, []>(() =>
    Promise.resolve(status),
  );
  getModelRegistry = jest.fn<Promise<unknown>, [RegistryRequest]>(() =>
    Promise.resolve(snapshot([], 'required')),
  );
  savePreferences = jest.fn<Promise<unknown>, [unknown]>(() =>
    Promise.resolve({ googleSubscriptionDisconnected: true }),
  );
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      loadPreferences: (): Promise<unknown> => Promise.resolve({}),
      onPreferencesSynced: (): (() => void) => () => undefined,
      getModelRegistry,
      savePreferences,
    },
  });
  const { GoogleSubscriptionConnection } =
    await import('../GoogleSubscriptionConnection');
  // The card reads the runtime through the desktop's CanopyClient
  // (`harnessSetup`), whose preload transport reaches the same handlers.
  const card = await withDesktopClient(<GoogleSubscriptionConnection />, {
    invoke: (channel, ...args) => {
      const [operationId] = args;
      if (channel === 'antigravity-runtime:status') return readStatus();
      if (channel === 'antigravity-runtime:install')
        return install(String(operationId));
      if (channel === 'antigravity-runtime:cancel')
        return cancel(String(operationId));
      return Promise.reject(new Error(`unexpected ${channel}`));
    },
    send: () => undefined,
    on: (channel, listener) => {
      if (channel === 'antigravity-runtime:progress')
        progress = (value): void => listener(value);
      return (): void => undefined;
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<Activity mode="visible">{card}</Activity>);
  });
  await flush();
  return card;
}

type CanopyClientTransport = RemoteIpcTransport;

/**
 * `element` under a CanopyClientProvider, as the app root mounts Settings,
 * with the desktop adapter over `transport`.
 */
async function withDesktopClient(
  element: React.JSX.Element,
  transport: CanopyClientTransport,
): Promise<React.JSX.Element> {
  const { CanopyClientProvider } =
    await import('@canopy/app-state/CanopyClientProvider');
  const { createIpcCanopyClient } = await import('@canopy/ipc-canopy-client');
  const client = createIpcCanopyClient(transport, {
    capabilities: {
      localExecution: true,
      terminalPty: false,
      fileSystemAccess: 'read-write',
      voice: false,
      settingsScope: 'full',
      pipelines: 'execute',
      routing: 'in-memory',
      overviewNotifications: false,
      harnessSetup: true,
    },
    openExternalUrl: () => undefined,
  });
  return <CanopyClientProvider client={client}>{element}</CanopyClientProvider>;
}

afterEach(async () => {
  act(() => root.unmount());
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  useModelCatalogStore.setState({ snapshot: null });
  container.remove();
  pending = undefined;
});

it('not installed: one press installs the CLI and signs in', async () => {
  await renderCard(NOT_INSTALLED);
  expect(container.textContent).toContain(INSTALLS_AND_SIGNS_IN);
  expect(connectRow()).not.toBeNull();
  // The row is the action: no separate Install button stands beside it.
  expect(buttonWithText('Install')).toBeUndefined();
  expect(install).not.toHaveBeenCalled();
  expect(signInsOpen()).toEqual([]);
});

it('a press installs with progress and Cancel, refreshes models, then opens the sign-in', async () => {
  await renderCard(NOT_INSTALLED);
  pressConnect();
  await flush();
  expect(install).toHaveBeenCalledTimes(1);
  expect(connectRow()).toBeNull();
  expect(container.textContent).toContain('Installing the Antigravity CLI…');
  expect(buttonWithText('Cancel')).toBeDefined();
  act(() => progress({ ...NOT_INSTALLED, phase: 'downloading' }));
  expect(container.textContent).toContain('Downloading the Antigravity CLI…');
  act(() => progress({ ...NOT_INSTALLED, phase: 'verifying' }));
  expect(container.textContent).toContain('Verifying download…');
  expect(getModelRegistry).not.toHaveBeenCalled();
  // The sign-in waits for the install.
  expect(signInsOpen()).toEqual([]);

  act(() => pending?.resolve(MANAGED));
  await flush();
  expect(buttonWithText('Cancel')).toBeUndefined();
  expect(getModelRegistry).toHaveBeenCalledWith({
    probe: true,
    recheck: true,
    antigravityConnectId: lastConnectId(),
  });
  expect(signInsOpen()).toEqual(['antigravity']);
  // Installed: the row no longer says it installs anything.
  expect(container.textContent).toContain(SIGNS_IN);
  expect(container.textContent).not.toContain(INSTALLS_AND_SIGNS_IN);
});

it.each(['connected', 'unknown', undefined] as const)(
  'installing the CLI preserves a %s Google sign-in with no models',
  async (state) => {
    await renderCard(NOT_INSTALLED);
    getModelRegistry.mockResolvedValue(snapshot([], state));
    pressConnect();
    await flush();
    act(() => pending?.resolve(MANAGED));
    await flush();
    expect(signInsOpen()).toEqual([]);
    expect(container.textContent).toContain(
      state === 'connected' ? 'Antigravity connected.' : 'Check connection',
    );
    if (state !== 'connected') {
      expect(buttonWithText('Connect account')).toBeUndefined();
      getModelRegistry.mockResolvedValue(snapshot([], 'connected'));
      act(() => button('Check connection').click());
      await flush();
      expect(getModelRegistry).toHaveBeenLastCalledWith({
        probe: true,
        recheck: true,
      });
      expect(container.textContent).toContain('Antigravity connected.');
      expect(signInsOpen()).toEqual([]);
    }
    expect(container.querySelector('[role="alert"]')).toBeNull();
  },
);

it('connected, the row names the managed CLI and offers no install', async () => {
  await withGoogleModels(async () => {
    await renderCard(MANAGED);
    expect(container.textContent).toContain(
      'Antigravity CLI 1.5.1: installed (managed)',
    );
    expect(buttonWithText('Install')).toBeUndefined();
    expect(connectRow()).toBeNull();
  });
});

it('keeps a newer registry update when a Google recheck finishes', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  useModelCatalogStore.setState({ snapshot: snapshot([], 'unknown') });
  await renderCard(MANAGED);
  let finishRead: ((value: ModelRegistrySnapshot) => void) | undefined;
  getModelRegistry.mockImplementationOnce(
    () =>
      new Promise<ModelRegistrySnapshot>((resolve) => {
        finishRead = resolve;
      }),
  );
  act(() => button('Check connection').click());
  await flush();
  expect(getModelRegistry).toHaveBeenLastCalledWith({
    probe: true,
    recheck: true,
  });
  const disconnected = snapshot([], 'unknown');
  act(() => useModelCatalogStore.getState().hydrate(disconnected));
  finishRead?.(snapshot(['gemini-3-pro'], 'connected'));
  await flush();
  expect(useModelCatalogStore.getState().snapshot).toBe(disconnected);
  expect(signInsOpen()).toEqual([]);
});

it('clears the connection check error when a late probe confirms Google sign-in', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  useModelCatalogStore.setState({ snapshot: snapshot([], 'unknown') });
  await renderCard(MANAGED);
  getModelRegistry.mockResolvedValue(snapshot([], 'unknown'));
  act(() => button('Check connection').click());
  await flush();
  expect(container.textContent).toContain(
    "Couldn't check your Google connection.",
  );
  act(() => useModelCatalogStore.getState().hydrate(snapshot([], 'connected')));
  await flush();
  expect(container.textContent).toContain('Antigravity connected.');
  expect(container.textContent).not.toContain(
    "Couldn't check your Google connection.",
  );
});

it.each([false, true])(
  'a late Google rejection continues only the original Connect action (superseded: %s)',
  async (superseded) => {
    const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
    useModelCatalogStore.setState({ snapshot: snapshot([], 'required') });
    await renderCard(MANAGED);
    getModelRegistry.mockResolvedValue(snapshot([], 'unknown'));
    pressConnect();
    await flush();
    const antigravityConnectId = lastConnectId();
    if (superseded) {
      act(() => button('Check connection').click());
      await flush();
    }
    act(() =>
      useModelCatalogStore.getState().hydrate(snapshot([], 'required')),
    );
    await flush();
    expect(signInsOpen()).toEqual([]);
    act(() =>
      useModelCatalogStore.getState().hydrate({
        ...snapshot([], 'required'),
        antigravityConnectId,
      }),
    );
    await flush();
    expect(signInsOpen()).toEqual(superseded ? [] : ['antigravity']);
  },
);

it('explains how to sign in when the paired desktop cannot report its Google session', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  const legacy = snapshot([]);
  useModelCatalogStore.setState({ snapshot: legacy });
  await renderCard(MANAGED);
  getModelRegistry.mockResolvedValue(legacy);
  act(() => button('Check connection').click());
  await flush();
  expect(container.textContent).toContain('Settings on the paired computer');
  expect(signInsOpen()).toEqual([]);
});

it('keeps confirmed access but reports an inconclusive model refresh until discovery finishes', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  const cached = {
    ...snapshot(['gemini-3-pro'], 'connected'),
    antigravityDiscovery: 'ready',
  } as const;
  useModelCatalogStore.setState({ snapshot: cached });
  await renderCard(MANAGED);
  getModelRegistry.mockResolvedValue({
    ...cached,
    antigravityDiscovery: 'inconclusive',
  });
  act(() => button('Refresh models').click());
  await flush();
  expect(container.textContent).toContain('Antigravity connected');
  expect(container.textContent).toContain(
    "Couldn't refresh Antigravity models.",
  );
  act(() => useModelCatalogStore.getState().hydrate({ ...cached }));
  await flush();
  expect(container.textContent).not.toContain(
    "Couldn't refresh Antigravity models.",
  );
  expect(signInsOpen()).toEqual([]);
});

it('requires a rejection from the post-install check before starting Google sign-in', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  await renderCard(NOT_INSTALLED);
  let finishRead: ((value: ModelRegistrySnapshot) => void) | undefined;
  getModelRegistry.mockImplementationOnce(
    () =>
      new Promise<ModelRegistrySnapshot>((resolve) => {
        finishRead = resolve;
      }),
  );
  pressConnect();
  await flush();
  act(() => pending?.resolve(MANAGED));
  await flush();
  expect(getModelRegistry).toHaveBeenLastCalledWith({
    probe: true,
    recheck: true,
    antigravityConnectId: lastConnectId(),
  });
  act(() => useModelCatalogStore.getState().hydrate(snapshot([], 'required')));
  finishRead?.(snapshot([], 'unknown'));
  await flush();
  expect(signInsOpen()).toEqual([]);
});

it('your own copy: a press signs in with it, without installing', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  useModelCatalogStore.setState({ snapshot: snapshot([], 'required') });
  await renderCard(OWN_COPY);
  expect(container.textContent).toContain(SIGNS_IN);
  expect(container.textContent).not.toContain(INSTALLS_AND_SIGNS_IN);
  pressConnect();
  await flush();
  expect(install).not.toHaveBeenCalled();
  expect(signInsOpen()).toEqual(['antigravity']);
});

it('checks whether Google has already accepted a login before opening Settings sign-in', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  useModelCatalogStore.setState({ snapshot: snapshot([], 'required') });
  await renderCard(OWN_COPY);
  getModelRegistry.mockResolvedValue(snapshot([], 'connected'));
  pressConnect();
  await flush();
  expect(getModelRegistry).toHaveBeenLastCalledWith({
    probe: true,
    recheck: true,
    antigravityConnectId: lastConnectId(),
  });
  expect(signInsOpen()).toEqual([]);
  expect(container.textContent).toContain('Antigravity connected.');
});

it('connected on your own copy, the row shows its path and still offers Install', async () => {
  await withGoogleModels(async () => {
    await renderCard(OWN_COPY);
    expect(container.textContent).toContain(
      'Antigravity CLI: your own copy at /opt/homebrew/bin/agy (version checked at launch)',
    );
    act(() => button('Install').click());
    await flush();
    expect(install).toHaveBeenCalledTimes(1);
  });
});

it('cancel returns the row to not installed', async () => {
  await renderCard(NOT_INSTALLED);
  pressConnect();
  await flush();
  const operationId = install.mock.calls[0]?.[0];
  act(() => button('Cancel').click());
  await flush();
  expect(cancel).toHaveBeenCalledWith(operationId);
  expect(container.textContent).toContain(INSTALLS_AND_SIGNS_IN);
  expect(container.textContent).not.toContain('Downloading');
  expect(container.textContent).not.toContain('Installing the');
  expect(buttonWithText('Cancel')).toBeUndefined();
  expect(connectRow()).not.toBeNull();
  expect(getModelRegistry).not.toHaveBeenCalled();
  // A cancelled install opens no sign-in.
  expect(signInsOpen()).toEqual([]);

  // A press after a cancel starts a fresh operation.
  pressConnect();
  await flush();
  expect(install).toHaveBeenCalledTimes(2);
  expect(install.mock.calls[1]?.[0]).not.toBe(operationId);
});

// CAN-6718 review: a window that joined another window's install only
// detaches on Cancel. The install goes on there, so this row says so instead
// of staying on its progress line with no controls, and can check it again.
it('a joined row that cancels says another window is installing and checks again', async () => {
  await renderCard(NOT_INSTALLED);
  cancel.mockImplementation(() => {
    pending?.resolve({
      ...NOT_INSTALLED,
      phase: 'downloading',
      detached: true,
    });
    return Promise.resolve();
  });
  pressConnect();
  await flush();
  act(() => button('Cancel').click());
  await flush();
  expect(container.textContent).toContain(
    'Another window is installing the Antigravity CLI.',
  );
  expect(container.textContent).not.toContain('Downloading');
  expect(buttonWithText('Cancel')).toBeUndefined();
  expect(buttonWithText('Install')).toBeUndefined();
  // The press that would start a second install is gone while it runs.
  expect(connectRow()).toBeNull();
  expect(signInsOpen()).toEqual([]);

  // Still installing there: the row keeps saying so.
  readStatus.mockResolvedValueOnce({ ...NOT_INSTALLED, phase: 'verifying' });
  act(() => button('Check again').click());
  await flush();
  expect(container.textContent).toContain(
    'Another window is installing the Antigravity CLI.',
  );
  // Finished there: the row offers the sign-in and refreshes models.
  readStatus.mockResolvedValueOnce(MANAGED);
  act(() => button('Check again').click());
  await flush();
  expect(container.textContent).not.toContain(
    'Another window is installing the Antigravity CLI.',
  );
  expect(container.textContent).toContain(SIGNS_IN);
  expect(container.textContent).not.toContain(INSTALLS_AND_SIGNS_IN);
  expect(connectRow()).not.toBeNull();
  expect(buttonWithText('Check again')).toBeUndefined();
  expect(getModelRegistry).toHaveBeenCalledWith({ probe: true, recheck: true });
});

it('an install another window is running shows as such, with Check again', async () => {
  await renderCard({ ...NOT_INSTALLED, phase: 'downloading' });
  expect(container.textContent).toContain(
    'Another window is installing the Antigravity CLI.',
  );
  expect(buttonWithText('Check again')).toBeDefined();
  expect(buttonWithText('Install')).toBeUndefined();
  expect(connectRow()).toBeNull();
});

it('a failed install shows the error in the row, opens no sign-in, and a press tries again', async () => {
  await renderCard(NOT_INSTALLED);
  pressConnect();
  await flush();
  act(() =>
    pending?.resolve({
      ...NOT_INSTALLED,
      phase: 'failed',
      error: 'Antigravity download was truncated. Try again.',
    }),
  );
  await flush();
  expect(container.textContent).toContain(
    'Antigravity download was truncated. Try again.',
  );
  expect(getModelRegistry).not.toHaveBeenCalled();
  expect(signInsOpen()).toEqual([]);
  pressConnect();
  await flush();
  expect(install).toHaveBeenCalledTimes(2);
});

it('a window showing another computer installs there through the tunnel', async () => {
  const { useRemoteControlStore } = await import('@/stores/remoteControlStore');
  useRemoteControlStore.setState({
    context: {
      mode: 'remote',
      deviceId: 'linux-host',
      name: 'Linux workstation',
      platform: 'linux',
    },
  });
  try {
    // The status shown is the controlled computer's, and install, cancel and
    // progress tunnel there too, so the row offers the same install.
    await renderCard(NOT_INSTALLED);
    expect(
      container.querySelector(
        '[data-testid="antigravity-runtime-remote-install"]',
      ),
    ).toBeNull();
    pressConnect();
    await flush();
    expect(install).toHaveBeenCalledTimes(1);
    expect(buttonWithText('Cancel')).toBeDefined();
  } finally {
    useRemoteControlStore.setState({ context: { mode: 'local' } });
  }
});

it('offers no install when unsupported', async () => {
  await renderCard({ ...NOT_INSTALLED, supported: false });
  expect(buttonWithText('Install')).toBeUndefined();
  expect(connectRow()).toBeNull();
});

it('refreshes models from the row and disconnects through More', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  const models = snapshot(['gemini-3-pro']);
  act(() => {
    useModelCatalogStore.getState().hydrate(models);
  });
  await renderCard(MANAGED);
  getModelRegistry.mockResolvedValue(models);
  act(() => button('Refresh models').click());
  await flush();
  expect(getModelRegistry).toHaveBeenCalledWith({ probe: true, recheck: true });
  expect(buttonWithText('Disconnect Antigravity')).toBeUndefined();
  const more = container.querySelector<HTMLButtonElement>(
    '[aria-label="More actions for Antigravity"]',
  );
  if (!more) throw new Error('Missing Antigravity More menu');
  act(() => more.click());
  const disconnect = document.querySelector<HTMLElement>(
    '[data-testid="antigravity-disconnect"]',
  );
  if (!disconnect) throw new Error('Missing Disconnect menu item');
  act(() => disconnect.click());
  await flush();
  expect(savePreferences).toHaveBeenCalledWith({
    googleSubscriptionDisconnected: true,
  });
});

// Google chats show only where main pins a CLI for the host. The picker and
// the Settings rows ask main a manifest-only question (host support), only
// once Google chats are switched on, and never the runtime status, which can
// resolve and hash the executable. The setup card alone reads the status.
const ANTIGRAVITY_FLAGS = {
  harness: 'canopy-desktop-antigravity-harness',
  released: 'canopy-desktop-antigravity-harness-released',
} as const;

/** Every window.api path a mount calls, in order. */
let apiCalls: string[] = [];

/**
 * A window.api that records every call. Paths in `answers` get real results;
 * any other method returns a promise that never settles (subscriptions return
 * an unsubscribe), so unrelated sections stay loading instead of failing.
 */
function recordingApi(
  answers: Record<string, (...args: unknown[]) => unknown>,
  path = 'api',
): unknown {
  const call = (...args: unknown[]): unknown => {
    apiCalls.push(path);
    const answer = answers[path];
    if (answer) return answer(...args);
    const name = path.split('.').at(-1) ?? '';
    return /^on[A-Z]/.test(name)
      ? (): void => undefined
      : new Promise<never>(() => undefined);
  };
  return new Proxy(call, {
    get: (_target, key): unknown =>
      key === 'then'
        ? undefined
        : recordingApi(answers, `${path}.${String(key)}`),
  });
}

/** The window.api path each CanopyClient channel the card uses stands for. */
const CHANNEL_API_PATHS: Readonly<Record<string, string>> = {
  'antigravity-runtime:status': 'api.antigravityRuntime.status',
  'antigravity-runtime:install': 'api.antigravityRuntime.install',
  'antigravity-runtime:cancel': 'api.antigravityRuntime.cancel',
  'antigravity-runtime:progress': 'api.antigravityRuntime.onProgress',
};

const runtimeListeners = new Set<(status: AntigravityRuntimeStatus) => void>();

/**
 * The CanopyClient transport beside recordingApi: a channel is recorded as
 * the window.api path it stands for and answered from `answers` the same
 * way; any other channel never settles.
 */
function recordingTransport(
  answers: Record<string, (...args: unknown[]) => unknown>,
): CanopyClientTransport {
  const record = (channel: string): string => {
    const path = CHANNEL_API_PATHS[channel] ?? `channel.${channel}`;
    apiCalls.push(path);
    return path;
  };
  return {
    invoke: (channel, ...args) => {
      const answer = answers[record(channel)];
      return answer
        ? Promise.resolve(answer(...args))
        : new Promise<never>(() => undefined);
    },
    send: () => undefined,
    on: (channel, listener) => {
      record(channel);
      if (channel === 'antigravity-runtime:progress')
        runtimeListeners.add(listener);
      return (): void => {
        runtimeListeners.delete(listener);
      };
    },
  };
}

async function mountWithApi(
  platform: NodeJS.Platform,
  flags: { harness: boolean; released: boolean },
  answers: Record<string, (...args: unknown[]) => unknown>,
  render: () => Promise<React.JSX.Element>,
  /** Other feature flags to switch on, by key. */
  otherFlags: readonly string[] = [],
): Promise<void> {
  apiCalls = [];
  Object.defineProperty(window, 'platform', {
    configurable: true,
    value: platform,
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: recordingApi(answers),
  });
  const { useFeatureFlagsStore } = await import('@/stores/featureFlagsStore');
  useFeatureFlagsStore.setState({
    isEnabled: (key) =>
      (key === ANTIGRAVITY_FLAGS.harness && flags.harness) ||
      (key === ANTIGRAVITY_FLAGS.released && flags.released) ||
      otherFlags.includes(key),
  });
  const element = await withDesktopClient(
    await render(),
    recordingTransport(answers),
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  if (render !== providers) {
    act(() => {
      root.render(element);
    });
    await flush();
    return;
  }
  // Settings › Providers shows its lists once every provider has been read,
  // or after its 1.5 s deadline (`SETTLE_DEADLINE_MS` in AccountTab). This
  // window.api never answers the other providers' reads, so the page shows
  // its lists at the deadline. The clock is a fake one for that wait only,
  // so no case spends it in real time.
  jest.useFakeTimers();
  try {
    act(() => {
      root.render(element);
    });
    await flush();
    await act(async () => {
      jest.advanceTimersByTime(1600);
      await Promise.resolve();
    });
    await flush();
  } finally {
    jest.useRealTimers();
  }
}

const runtimeCalls = (): string[] =>
  apiCalls.filter((path) => path.startsWith('api.antigravityRuntime.'));

async function picker(): Promise<React.JSX.Element> {
  const { ModelPicker } = await import('../../chat/ModelPicker');
  return (
    <ModelPicker
      currentModel="claude-opus-4-1"
      onModelChange={(): void => undefined}
      allowAntigravity
    />
  );
}

// Settings › Providers lists Antigravity while its harness flag is on, with
// the Labs badge until it is released; the Labs tab lists no providers.
async function providers(): Promise<React.JSX.Element> {
  const { AccountTab } = await import('../AccountTab');
  return <AccountTab />;
}

beforeAll(() => {
  // The composer mounts a terminal surface jsdom can't paint.
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

it('a picker mount with Google chats off asks main nothing about Antigravity', async () => {
  await mountWithApi(
    'linux',
    { harness: false, released: false },
    { 'api.antigravityRuntime.hostSupported': () => Promise.resolve(true) },
    picker,
  );
  expect(runtimeCalls()).toEqual([]);
});

it('a picker mount with Google chats on reads host support, never the runtime status', async () => {
  await mountWithApi(
    'linux',
    { harness: true, released: true },
    {
      'api.antigravityRuntime.hostSupported': () => Promise.resolve(true),
      'api.antigravityRuntime.status': () => Promise.resolve(NOT_INSTALLED),
    },
    picker,
  );
  expect(runtimeCalls()).toEqual(['api.antigravityRuntime.hostSupported']);
});

/** Whether the Google row is on the page at all. */
function googleRowShown(): boolean {
  return (
    container.querySelector(
      '[data-testid="google-subscription-connection"]',
    ) !== null
  );
}

it.each([
  ['linux', true, true],
  ['linux', false, false],
  ['darwin', true, true],
] as const)(
  'Settings › Providers on %s with host support %p shows the Google card: %p',
  async (platform, supported, shown) => {
    await mountWithApi(
      platform,
      { harness: true, released: false },
      {
        'api.antigravityRuntime.hostSupported': () =>
          Promise.resolve(supported),
        'api.antigravityRuntime.status': () =>
          Promise.resolve({ ...NOT_INSTALLED, supported }),
        'api.antigravityRuntime.onProgress': () => (): void => undefined,
        'api.onPreferencesSynced': () => (): void => undefined,
        'api.loadPreferences': () => Promise.resolve({}),
      },
      providers,
    );
    expect(
      container.querySelector('[data-testid="antigravity-runtime"]') !== null,
    ).toBe(shown);
    // The row itself, whatever it has read: a row with no runtime status
    // still counts as shown.
    expect(googleRowShown()).toBe(shown);
    // Only the card itself reads the full status, and only when it shows.
    expect(runtimeCalls().includes('api.antigravityRuntime.status')).toBe(
      shown,
    );
  },
);

it('shows a managed CLI installed by remote sign-in before any terminal exit', async () => {
  await mountWithApi(
    'darwin',
    { harness: true, released: true },
    {
      'api.antigravityRuntime.hostSupported': () => Promise.resolve(true),
      'api.antigravityRuntime.status': () => OWN_COPY,
      'api.loadPreferences': () => Promise.resolve({}),
    },
    providers,
  );
  expect(container.textContent).toContain('your own copy');
  act(() => {
    for (const listener of runtimeListeners) listener(MANAGED);
  });
  await flush();
  expect(container.textContent).not.toContain('your own copy');
  expect(container.textContent).toContain(MANAGED.version);
});

it('shows the managed CLI when a Google sign-in installed it, even if login failed', async () => {
  let status = OWN_COPY;
  let exit: (event: AuthTerminalExitEvent) => void = () => {};
  const isExitListener = (value: unknown): value is typeof exit =>
    typeof value === 'function';
  await mountWithApi(
    'darwin',
    { harness: true, released: true },
    {
      'api.antigravityRuntime.hostSupported': () => Promise.resolve(true),
      'api.antigravityRuntime.status': () => status,
      'api.loadPreferences': () => Promise.resolve({}),
      'api.authTerminal.onExit': (listener) => {
        if (isExitListener(listener)) exit = listener;
        return (): void => undefined;
      },
    },
    providers,
  );
  expect(container.textContent).toContain('your own copy');
  status = MANAGED;
  const failed = { sessionId: 'login', exitCode: 1, signal: null };
  act(() => exit({ ...failed, provider: 'claude' }));
  await flush();
  expect(container.textContent).toContain('your own copy');
  act(() => exit({ ...failed, provider: 'antigravity' }));
  await flush();
  expect(container.textContent).not.toContain('your own copy');
  expect(container.textContent).toContain(MANAGED.version);
});

// The other providers' flags and the channels their status reads use.
const OTHER_PROVIDERS = {
  cursor: {
    flag: 'canopy-desktop-cursor-harness',
    status: 'channel.cursor-connection:status',
  },
  copilot: {
    flag: 'canopy-desktop-copilot-harness',
    status: 'channel.copilot-connection:status',
  },
  opencode: {
    flag: 'canopy-desktop-opencode-harness',
    status: 'channel.opencode-connection:status',
  },
} as const;

/** A provider this computer can run that is not set up. */
const NOT_SET_UP = {
  supported: true,
  installed: false,
  enabled: false,
  version: '1.0.0',
  phase: 'idle',
};

/** Ollama's whole status on a Mac: installed or not, its server stopped. */
function ollamaState(ready: boolean): OllamaState {
  return {
    port: 11434,
    status: 'stopped',
    models: [],
    mode: 'managed',
    installation: {
      platform: 'darwin',
      ready,
      path: ready ? '/Applications/Ollama.app' : null,
      version: ready ? '0.9.0' : null,
      source: ready ? 'installed' : 'not-found',
      checkedAt: '2026-11-27T00:00:00.000Z',
      automaticInstallSupported: true,
    },
  };
}

// The host check answers a moment after the page opens. Only Antigravity's
// own status follows it: the other providers were read once, when the page
// mounted, and are not read again. Ollama answers as not installed, so its
// install row mounts: the row starts on the page's answer and reads nothing.
it('Settings › Providers reads the other providers once, whatever the host check answers', async () => {
  let answerHostCheck: (supported: boolean) => void = () => undefined;
  const hostCheck = new Promise<boolean>((resolve) => {
    answerHostCheck = resolve;
  });
  await mountWithApi(
    'darwin',
    { harness: true, released: false },
    {
      // Held back until every other read has answered.
      'api.antigravityRuntime.hostSupported': () => hostCheck,
      'api.antigravityRuntime.status': () => Promise.resolve(NOT_INSTALLED),
      'api.antigravityRuntime.onProgress': () => (): void => undefined,
      'api.onPreferencesSynced': () => (): void => undefined,
      'api.loadPreferences': () => Promise.resolve({}),
      [OTHER_PROVIDERS.cursor.status]: () => NOT_SET_UP,
      [OTHER_PROVIDERS.copilot.status]: () => NOT_SET_UP,
      [OTHER_PROVIDERS.opencode.status]: () => NOT_SET_UP,
      'api.getOllamaState': () => Promise.resolve(ollamaState(false)),
      'api.onOllamaStatus': () => (): void => undefined,
      'api.onOllamaInstallProgress': () => (): void => undefined,
    },
    providers,
    Object.values(OTHER_PROVIDERS).map((provider) => provider.flag),
  );
  // The install row is on the page and ready to press: it knows how this
  // computer installs Ollama from the page's read.
  const installRow = container.querySelector<HTMLButtonElement>(
    '[data-testid="settings-providers-not-connected"] [data-testid="ollama-install"]',
  );
  expect(installRow).not.toBeNull();
  expect(installRow?.disabled).toBe(false);
  const reads = (path: string): number =>
    apiCalls.filter((call) => call === path).length;
  const otherReads = (): Record<string, number> => ({
    cursor: reads(OTHER_PROVIDERS.cursor.status),
    copilot: reads(OTHER_PROVIDERS.copilot.status),
    opencode: reads(OTHER_PROVIDERS.opencode.status),
    ollama: reads('api.getOllamaState'),
  });
  const once = { cursor: 1, copilot: 1, opencode: 1, ollama: 1 };
  expect(otherReads()).toEqual(once);
  expect(runtimeCalls()).not.toContain('api.antigravityRuntime.status');

  await act(async () => {
    answerHostCheck(true);
    await hostCheck;
  });
  await flush();
  expect(runtimeCalls()).toContain('api.antigravityRuntime.status');
  expect(otherReads()).toEqual(once);
});

// Choosing or detecting an install in Ollama's own dialog saves no
// preference; Ollama publishes its status instead, and its row follows that.
it('Settings › Providers moves Ollama to Connected when its status says it is set up', async () => {
  // Every listener on the page: the list's and the row's own.
  const listeners: ((state: unknown) => void)[] = [];
  const isStatusListener = (
    value: unknown,
  ): value is (state: unknown) => void => typeof value === 'function';
  const publish = (state: unknown): void => {
    for (const listener of listeners) listener(state);
  };
  await mountWithApi(
    'darwin',
    { harness: false, released: false },
    {
      'api.onPreferencesSynced': () => (): void => undefined,
      'api.loadPreferences': () => Promise.resolve({}),
      'api.getOllamaState': () => Promise.resolve(ollamaState(false)),
      'api.onOllamaStatus': (listener) => {
        if (isStatusListener(listener)) listeners.push(listener);
        return (): void => undefined;
      },
    },
    providers,
  );
  const listOf = (testId: string): Element | null =>
    container.querySelector(`[data-testid="${testId}"]`);
  const inList = (list: string): boolean =>
    listOf(list)?.querySelector('[data-testid^="settings-provider-ollama"]') !=
    null;
  expect(inList('settings-providers-not-connected')).toBe(true);

  act(() => {
    publish(ollamaState(true));
  });
  await flush();
  expect(inList('settings-providers-connected')).toBe(true);
  expect(inList('settings-providers-not-connected')).toBe(false);
});

it('Settings › Providers on Windows shows no Google card and never asks main', async () => {
  await mountWithApi(
    'win32',
    { harness: true, released: false },
    { 'api.antigravityRuntime.hostSupported': () => Promise.resolve(true) },
    providers,
  );
  expect(container.querySelector('[data-testid="antigravity-runtime"]')).toBe(
    null,
  );
  expect(googleRowShown()).toBe(false);
  expect(runtimeCalls()).toEqual([]);
});

// A host older than the host-support channel refuses it. Such a host
// predates Linux support: a macOS one reports supported, a Linux one doesn't.
it.each([
  ['darwin', true],
  ['linux', false],
] as const)(
  'controlling an older %s host follows its status: supported %p',
  async (platform, supported) => {
    await mountWithApi(
      platform,
      { harness: true, released: false },
      {
        // The text an older host sends, as a desktop remote window gets it.
        'api.antigravityRuntime.hostSupported': () =>
          Promise.reject(
            new Error(
              'Error invoking remote method \'antigravity-runtime:host-support\': Error: "antigravity-runtime:host-support" is not available while controlling another computer.',
            ),
          ),
        'api.antigravityRuntime.status': () =>
          Promise.resolve({ ...NOT_INSTALLED, supported }),
        'api.antigravityRuntime.onProgress': () => (): void => undefined,
        'api.onPreferencesSynced': () => (): void => undefined,
        'api.loadPreferences': () => Promise.resolve({}),
      },
      providers,
    );
    expect(
      container.querySelector('[data-testid="antigravity-runtime"]') !== null,
    ).toBe(supported);
    expect(googleRowShown()).toBe(supported);
    // The fallback reads status right after the refusal; a shown card reads
    // it once more for itself.
    expect(runtimeCalls().slice(0, 2)).toEqual([
      'api.antigravityRuntime.hostSupported',
      'api.antigravityRuntime.status',
    ]);
    expect(
      runtimeCalls().filter((call) => call === 'api.antigravityRuntime.status'),
    ).toHaveLength(supported ? 2 : 1);
  },
);

it('any other host-support failure hides the Google card without a status read', async () => {
  await mountWithApi(
    'linux',
    { harness: true, released: false },
    {
      'api.antigravityRuntime.hostSupported': () =>
        Promise.reject(new Error('Antigravity setup window is unavailable.')),
      'api.antigravityRuntime.status': () => Promise.resolve(NOT_INSTALLED),
    },
    providers,
  );
  expect(container.querySelector('[data-testid="antigravity-runtime"]')).toBe(
    null,
  );
  expect(googleRowShown()).toBe(false);
  expect(runtimeCalls()).toEqual(['api.antigravityRuntime.hostSupported']);
});

it('reenables Check connection after hiding Providers during a check', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  useModelCatalogStore.setState({ snapshot: snapshot([], 'unknown') });
  const card = await renderCard(MANAGED);
  const pendingCheck = Promise.withResolvers<ModelRegistrySnapshot>();
  getModelRegistry.mockReturnValueOnce(pendingCheck.promise);
  act(() => button('Check connection').click());
  await flush();
  act(() => root.render(<Activity mode="hidden">{card}</Activity>));
  pendingCheck.resolve(snapshot([], 'required'));
  await flush();
  act(() => root.render(<Activity mode="visible">{card}</Activity>));
  await flush();
  expect(button('Check connection').disabled).toBe(false);
  expect(signInsOpen()).toEqual([]);
});

it('keeps the model refresh warning when the row moves into Connected', async () => {
  const { useModelCatalogStore } = await import('@/stores/modelCatalogStore');
  useModelCatalogStore.setState({ snapshot: snapshot([], 'unknown') });
  const card = await renderCard(MANAGED);
  getModelRegistry.mockResolvedValueOnce({
    ...snapshot([], 'connected'),
    antigravityDiscovery: 'inconclusive',
  });
  act(() => button('Check connection').click());
  await flush();
  act(() => root.render(<section key="connected">{card}</section>));
  await flush();
  expect(container.textContent).toContain('Antigravity connected');
  expect(container.textContent).toContain(
    "Couldn't refresh Antigravity models.",
  );
  act(() =>
    useModelCatalogStore.getState().hydrate({
      ...snapshot([], 'connected'),
      antigravityDiscovery: 'ready',
    }),
  );
  await flush();
  expect(container.textContent).not.toContain(
    "Couldn't refresh Antigravity models.",
  );
});
