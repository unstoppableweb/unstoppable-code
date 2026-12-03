/** @jest-environment jsdom */
/**
 * The Bots the Memory panel lists (CAN-8681, BOTS-25 phase 03b). Which Bots
 * comes only from the memory client's `listBotScopes`
 * (`core.memory.scopes.list`); names and order come from the Bot registry.
 * A host without `listBotScopes` (the web) lists none and reads nothing, and
 * Bots turned off in Labs, a failed read or no client list none. A scope
 * list that cannot be read is told apart from an empty one, with the
 * registry's live rows, so a Bot's page can still name its own Bot.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsClient, BotsSnapshot, CanopyClient } from '@canopy/app-core';
import type { LocalMemoryClient } from '@canopy/app-core/local-memory';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import {
  useMemoryScopeBots,
  useMemoryScopeBotsState,
} from '../MemoryScopePicker';
import { memoryScopeChoices } from '../memory-scope-choices';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WRITER: BotId = 'bot_01jdc4xk2m8q7r9s5t6v3w0yzn';
const RESEARCHER: BotId = 'bot_01jdc4xk2m8q7r9s5t6v3w0yza';

function record(
  botId: BotId,
  name: string,
  kind: 'default' | 'custom' = 'custom',
): unknown {
  return { botId, name, kind, deletedAt: null };
}

const REGISTRY = {
  status: 'ready',
  writable: true,
  bots: [
    record(WRITER, 'Writer'),
    record(APP_ADVISOR_BOT_ID, 'Orchestrator', 'default'),
    record(RESEARCHER, 'Researcher'),
  ],
} as unknown as BotsSnapshot;

interface Harness {
  readonly canopy: CanopyClient;
  readonly list: jest.Mock<Promise<BotsSnapshot>, []>;
  /** Fires the registry's change event, as Labs or a focus does. */
  readonly change: () => void;
}

function harness(snapshot: BotsSnapshot = REGISTRY): Harness {
  const listeners = new Set<() => void>();
  const list = jest.fn(() => Promise.resolve(snapshot));
  const bots = {
    list,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  } as unknown as BotsClient;
  return {
    canopy: { capabilities: {}, bots } as unknown as CanopyClient,
    list,
    change: () => {
      for (const listener of listeners) listener();
    },
  };
}

function memoryClient(
  listBotScopes?: () => Promise<readonly BotId[]>,
): LocalMemoryClient {
  return (listBotScopes
    ? { listBotScopes }
    : {}) as unknown as LocalMemoryClient;
}

function Probe({
  client,
}: {
  readonly client: LocalMemoryClient | null;
}): JSX.Element {
  const bots = useMemoryScopeBots(client);
  const choices = memoryScopeChoices(
    {
      scope: { scope: 'user' },
      label: 'Your memories',
      savedFor: 'every project',
    },
    bots,
  );
  return (
    <output data-testid="bots">
      {bots === null
        ? 'none'
        : choices.bots.map((choice) => choice.panelScope.label).join(',')}
    </output>
  );
}

function StateProbe({
  client,
}: {
  readonly client: LocalMemoryClient | null;
}): JSX.Element {
  const state = useMemoryScopeBotsState(client);
  const names = (bots: readonly { readonly name: string }[]): string =>
    bots.map((bot) => bot.name).join(',');
  return (
    <output data-testid="state">
      {state.status === 'listed'
        ? `listed:${names(state.bots)}`
        : state.status === 'unavailable'
          ? `unavailable:${names(state.registry)}`
          : 'none'}
    </output>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(
  canopy: CanopyClient,
  client: LocalMemoryClient | null,
): Promise<void> {
  await act(async () => {
    root.render(
      <CanopyClientProvider client={canopy}>
        <Probe client={client} />
      </CanopyClientProvider>,
    );
    await Promise.resolve();
  });
}

async function renderState(
  canopy: CanopyClient,
  client: LocalMemoryClient | null,
): Promise<void> {
  await act(async () => {
    root.render(
      <CanopyClientProvider client={canopy}>
        <StateProbe client={client} />
      </CanopyClientProvider>,
    );
    await Promise.resolve();
  });
}

const shownState = (): string | null | undefined =>
  container.querySelector('[data-testid="state"]')?.textContent;

const shown = (): string | null | undefined =>
  container.querySelector('[data-testid="bots"]')?.textContent;

describe('useMemoryScopeBots (CAN-8681)', () => {
  it('lists only the Bots the scope list names, default Bot first, with registry names', async () => {
    const { canopy } = harness();
    const listBotScopes = jest.fn(
      (): Promise<readonly BotId[]> =>
        Promise.resolve([RESEARCHER, APP_ADVISOR_BOT_ID]),
    );
    await render(canopy, memoryClient(listBotScopes));
    expect(shown()).toBe('Orchestrator,Researcher');
    expect(listBotScopes).toHaveBeenCalledTimes(1);
  });

  it('lists no Bot and reads nothing on a host without a scope list (the web)', async () => {
    const { canopy, list } = harness();
    await render(canopy, memoryClient());
    expect(shown()).toBe('none');
    expect(list).not.toHaveBeenCalled();
  });

  it('reads nothing when the caller passes no client', async () => {
    const { canopy, list } = harness();
    await render(canopy, null);
    expect(shown()).toBe('none');
    expect(list).not.toHaveBeenCalled();
  });

  it('lists no Bot while the scope list is empty (Bots off in Labs) or fails', async () => {
    const { canopy } = harness();
    await render(
      canopy,
      memoryClient(() => Promise.resolve([])),
    );
    expect(shown()).toBe('none');
    await render(
      canopy,
      memoryClient(() => Promise.reject(new Error('policy unavailable'))),
    );
    expect(shown()).toBe('none');
  });

  it('lists no Bot named only by the scope list, without a registry row', async () => {
    const { canopy } = harness({ status: 'unavailable' });
    await render(
      canopy,
      memoryClient(() => Promise.resolve([WRITER])),
    );
    expect(shown()).toBe('none');
  });

  it('reads the scope list again on a registry change event', async () => {
    const { canopy, change } = harness();
    let listed: readonly BotId[] = [WRITER];
    await render(
      canopy,
      memoryClient(() => Promise.resolve(listed)),
    );
    expect(shown()).toBe('Writer');
    listed = [];
    await act(async () => {
      change();
      await Promise.resolve();
    });
    expect(shown()).toBe('none');
    listed = [WRITER, RESEARCHER];
    await act(async () => {
      change();
      await Promise.resolve();
    });
    expect(shown()).toBe('Writer,Researcher');
  });
});

describe('useMemoryScopeBotsState (CAN-8681)', () => {
  it('tells a scope list that cannot be read from an empty one, with the live registry rows', async () => {
    const deleted = {
      status: 'ready',
      writable: true,
      bots: [
        record(WRITER, 'Writer'),
        record(APP_ADVISOR_BOT_ID, 'Orchestrator', 'default'),
        record(RESEARCHER, 'Researcher'),
        { ...(record(RESEARCHER, 'Gone') as object), deletedAt: '2026-12-01' },
      ],
    } as unknown as BotsSnapshot;
    const { canopy } = harness(deleted);
    await renderState(
      canopy,
      memoryClient(() =>
        Promise.reject(
          new Error('core.memory.scopes.list is not available here.'),
        ),
      ),
    );
    expect(shownState()).toBe('unavailable:Writer,Orchestrator,Researcher');
    await renderState(
      canopy,
      memoryClient(() => Promise.resolve([])),
    );
    expect(shownState()).toBe('none');
    await renderState(
      canopy,
      memoryClient(() => Promise.resolve([WRITER])),
    );
    expect(shownState()).toBe('listed:Writer');
  });

  it('keeps no registry rows when both reads fail, and reads nothing without a scope list', async () => {
    const { canopy } = harness({ status: 'unavailable' });
    await renderState(
      canopy,
      memoryClient(() => Promise.reject(new Error('refused'))),
    );
    expect(shownState()).toBe('unavailable:');
    const web = harness();
    await renderState(web.canopy, memoryClient());
    expect(shownState()).toBe('none');
    expect(web.list).not.toHaveBeenCalled();
  });
});
