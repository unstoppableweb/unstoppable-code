import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyCoreRelayReply } from '../../../../shared/canopy-core-relay';
import type { DesktopCanopyDispatcher } from '../../desktop-runtime';
import type { RendererRelayEvent } from '../relay';

type Page = 'main' | 'app-advisor';
type Send = (
  request: Record<string, unknown>,
  page?: Page | 'other',
) => Promise<CanopyCoreRelayReply>;

const HEALTH = 'core.runtime.health.get';
const URLS = {
  main: 'canopy://app/index.html',
  'app-advisor': 'canopy://app/advisor.html',
  other: 'https://example.com/index.html',
} as const;

function pageEvent(page: keyof typeof URLS, id: number): RendererRelayEvent {
  const frame = {
    url: URLS[page],
    detached: false,
    isDestroyed: (): boolean => false,
  };
  return {
    sender: {
      id,
      mainFrame: frame,
      getURL: (): string => frame.url,
      isDestroyed: (): boolean => false,
      on: (): void => undefined,
      removeListener: (): void => undefined,
    },
    senderFrame: frame,
  };
}

async function startRelay(): Promise<{
  readonly send: Send;
  readonly served: string[];
  readonly close: () => void;
}> {
  const served: string[] = [];
  const serve = (method: string): Promise<never> => {
    served.push(method);
    return Promise.reject(
      new CanopyOperationError({
        kind: 'not_found',
        message: 'Reached the core.',
        retry: { kind: 'never' },
      }),
    );
  };
  const dispatcher = {
    query: (method: string): Promise<unknown> =>
      method === HEALTH
        ? Promise.resolve({
            runtime: {
              runtimeId: 'runtime',
              hostId: 'host',
              authorityId: null,
              profile: 'core+worker',
              daemonEpoch: 'epoch',
              protocolVersions: [1],
              state: 'ready',
            },
            checks: [],
          })
        : serve(method),
    instruction: serve,
    openStream: serve,
    interfaceTools: { hasLease: (): boolean => false },
  } as unknown as DesktopCanopyDispatcher;
  const events = {
    main: pageEvent('main', 1),
    'app-advisor': pageEvent('app-advisor', 2),
    other: pageEvent('other', 3),
  };
  const handle = jest.spyOn(ipcMain, 'handle');
  const { registerCanopyCoreRelayHandlers, RENDERER_RELAY_GRANTS } =
    await import('../../../ipc/canopy-core-relay');
  const { resolveTrustedRelaySurface } = await import('../trusted-surface');
  const { close } = registerCanopyCoreRelayHandlers(dispatcher, (event) =>
    resolveTrustedRelaySurface(
      event,
      (['main', 'app-advisor'] as const).map((surface) => ({
        surface,
        url: URLS[surface],
        window: {
          isDestroyed: (): boolean => false,
          webContents: events[surface].sender,
        },
      })),
      RENDERER_RELAY_GRANTS,
    ),
  );
  const registered = handle.mock.calls.find(
    ([channel]) => channel === IPC_CHANNELS.canopyCoreRelay,
  )?.[1] as unknown as (
    event: RendererRelayEvent,
    request: unknown,
  ) => Promise<CanopyCoreRelayReply>;
  handle.mockRestore();
  return {
    served,
    close,
    send: (request, page = 'main') => registered(events[page], request),
  };
}

const refusal = (reply: CanopyCoreRelayReply): string =>
  reply.ok ? 'answered' : reply.error.kind;

describe('what a page may ask the core for through the relay (golden)', () => {
  let relay: Awaited<ReturnType<typeof startRelay>>;

  beforeAll(async () => {
    relay = await startRelay();
  }, 60_000);

  beforeEach(() => {
    relay.served.length = 0;
  });

  afterAll(() => relay.close());

  it('passes on a method on the list', async () => {
    const params = { workspaceId: 'project' };
    expect(
      refusal(
        await relay.send({
          kind: 'request',
          method: 'core.workspace.get',
          params,
        }),
      ),
    ).toBe('not_found');
    expect(relay.served).toEqual(['core.workspace.get']);
  });

  it.each([
    ['request', 'core.panelLayout.worktree.save'],
    ['request', 'core.sidebar.group.create'],
    ['request', 'core.workEntry.delete'],
    ['request', 'core.config.telemetrySync.syncNow'],
    ['request', 'core.workspace.file.anything'],
    ['request', 'core.config.update'],
    ['request', 'toString'],
    ['openStream', 'core.automation.changes'],
    ['openStream', 'core.workspace.get'],
  ])('refuses a %s for %s before it reaches the core', async (kind, method) => {
    const reply = await relay.send({ kind, method, params: {} });
    expect(['capability_unavailable', 'invalid_argument']).toContain(
      refusal(reply),
    );
    expect(relay.served).toEqual([]);
  });

  it.each(['main', 'app-advisor'] as const)(
    'refuses the %s page every method the core has that is not on its list',
    async (page) => {
      const [{ RELAY_DEFINITIONS }, { INTERFACE_RELAY_ALLOWLIST }] =
        await Promise.all([
          import('../definitions'),
          import('../interface-allowlist.generated'),
        ]);
      const lists = INTERFACE_RELAY_ALLOWLIST.authority;
      const unlisted = [
        ...Object.keys(RELAY_DEFINITIONS.queries)
          .filter((method) => !lists.query.includes(method))
          .map((method) => ({ kind: 'request', method })),
        ...Object.keys(RELAY_DEFINITIONS.instructions)
          .filter((method) => !lists.instruction.includes(method))
          .map((method) => ({ kind: 'request', method })),
        ...Object.keys(RELAY_DEFINITIONS.streams)
          .filter((method) => !lists.stream.includes(method))
          .map((method) => ({ kind: 'openStream', method })),
      ];
      expect(unlisted.length).toBeGreaterThan(0);
      const answers: string[] = [];
      for (const { kind, method } of unlisted)
        answers.push(
          refusal(await relay.send({ kind, method, params: {} }, page)),
        );
      expect(relay.served).toEqual([]);
      expect(new Set(answers)).toEqual(new Set(['capability_unavailable']));
    },
  );

  it('keeps the shorter list for the App Advisor page', async () => {
    const request = {
      kind: 'request',
      method: 'core.workspace.get',
      params: { workspaceId: 'project' },
    };
    expect(refusal(await relay.send(request, 'app-advisor'))).toBe(
      'capability_unavailable',
    );
    expect(relay.served).toEqual([]);
  });

  it.each([
    {
      name: 'a page the app does not own',
      page: 'other',
      params: { workspaceId: 'project' },
      kind: 'permission_denied',
    },
    {
      name: 'parameters the method does not take',
      page: 'main',
      params: { workspaceId: 7 },
      kind: 'invalid_argument',
    },
  ] as const)('refuses $name', async ({ page, params, kind }) => {
    const reply = await relay.send(
      { kind: 'request', method: 'core.workspace.get', params },
      page,
    );
    expect(refusal(reply)).toBe(kind);
    expect(relay.served).toEqual([]);
  });
});
