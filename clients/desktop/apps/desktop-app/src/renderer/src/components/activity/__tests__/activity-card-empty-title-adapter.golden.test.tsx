/** @jest-environment jsdom */
/**
 * CAN-8887: an empty Activity card's title goes through the real chain, the
 * Activity adapter to `ActivityPanel` to the card, for a scope that serves
 * only some sections (a paired task). The sections it names follow what the
 * scope serves while it's open: a cloud task's Workspace files leave once
 * the web core says it serves none (the rail shows the same section list).
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { createDesktopCanopyClient } from '@/client/ipc-canopy-client';
import { refreshCloudWorkspaceFiles } from '@/cloud-chats/cloud-workspace-file-list';
import { qualifyPairedId } from '@/stores/chat/paired-computer/translate';
import { SharedActivityPanelAdapter } from '../SharedActivityPanelAdapter';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE = '33333333-3333-4333-8333-333333333333';
const PROJECT = `web-core:${WORKSPACE}`;
const MAC = 'Mb8kQz3Vh2xN0pRt5LwY7a';
const OTHER = "Other activity for this task doesn't show here.";

/**
 * This computer's bridges, inert: every member answers a no-op that is both
 * an unsubscribe and a promise of nothing, so the adapter's subscriptions
 * and reads mount without a main process.
 */
function inertBridge(): unknown {
  const answer = (): unknown =>
    Object.assign((): void => undefined, {
      then: (resolve: (value: undefined) => void): void => resolve(undefined),
    });
  return new Proxy({}, { get: () => new Proxy({}, { get: () => answer }) });
}

describe("an empty Activity card's title through the adapter (CAN-8887)", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  const previousApi: unknown = Reflect.get(window, 'api');
  const previousMcp: unknown = Reflect.get(window, 'mcpServers');

  beforeEach(() => {
    Object.defineProperty(window, 'api', {
      value: inertBridge(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, 'mcpServers', {
      value: {
        onAuthChanged: (): (() => void) => () => undefined,
        listDetected: (): Promise<unknown> =>
          Promise.resolve({ servers: [], warnings: [] }),
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    for (const [key, value] of [
      ['api', previousApi],
      ['mcpServers', previousMcp],
    ] as const)
      Object.defineProperty(window, key, {
        value,
        configurable: true,
        writable: true,
      });
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  async function mount(
    projectId: string,
    worktreeId: string,
    layout: 'stack' | 'card',
  ): Promise<void> {
    const element = document.createElement('div');
    document.body.append(element);
    container = element;
    const mounted = createRoot(element);
    root = mounted;
    await act(async () => {
      mounted.render(
        createElement(CanopyClientProvider, {
          client: createDesktopCanopyClient(),
          children: (
            <SharedActivityPanelAdapter
              worktreeSelection={{ projectId, worktreeId }}
              layout={layout}
            />
          ),
        }),
      );
      await Promise.resolve();
    });
  }

  it("names a paired task's served sections in its empty card, through the adapter and ActivityPanel", async () => {
    await mount(
      qualifyPairedId(MAC, 'proj-1'),
      qualifyPairedId(MAC, 'wt-1'),
      'card',
    );
    const title = container
      ?.querySelector('[data-testid="activity-card-empty"]')
      ?.textContent?.trim();
    expect(title).toMatch(/^Nothing yet in .*Agent Tasks/);
    expect(title).toContain(OTHER);
    expect(title).not.toContain('Plans');
  });

  it("drops a cloud task's Workspace files once the web core serves none, which the empty card's title reads", async () => {
    // Read once: the project has no workspace files yet.
    await refreshCloudWorkspaceFiles(
      {
        invoke: () =>
          Promise.resolve({
            ok: true,
            value: { artifacts: [], nextCursor: null },
          }),
      },
      WORKSPACE,
    );
    await mount(PROJECT, 'web-core:task-1', 'stack');
    // The rail lists each section the adapter keeps, with its reorder handle.
    const shown = (): boolean =>
      (container?.textContent ?? '').includes('Reorder workspace-files');
    expect(shown()).toBe(true);

    // The web core says it serves no workspace files for this project.
    await act(async () => {
      await refreshCloudWorkspaceFiles(
        {
          invoke: () =>
            Promise.resolve({
              ok: false,
              error: {
                kind: 'capability_unavailable',
                message: 'This core does not serve owner.kind.',
                details: { option: 'owner.kind' },
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.runtime.manifest',
                },
              },
            }),
        },
        WORKSPACE,
      );
    });
    expect(shown()).toBe(false);
  });
});
