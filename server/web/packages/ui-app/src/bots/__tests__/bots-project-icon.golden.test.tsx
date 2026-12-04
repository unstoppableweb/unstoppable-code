/** @jest-environment jsdom */
/**
 * CAN-8938 golden: the first Bot pinned to a project replaces the project's
 * icon in the sidebar, named on hover, on every project header (one that can
 * be reordered and one that cannot); the project's menu unpins each Bot from
 * that project only.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot, CanopyCapabilities } from '@canopy/app-core';
import type { BotsSidebarActions } from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { SidebarSurface } from '../../code/shell/SidebarSurface';
import { BotsProjectGlyph } from '../BotsProjectGlyph';
import { BotsProjectUnpinMenuItems } from '../BotsProjectMenuItems';
import { botsProjectUnpinMenuItems } from '../bot-sidebar-menus';

// The stand-in keeps the real Tooltip's replay contract: `replayBlock` puts
// the block class on the bubble, which portals outside the masked sidebar.
jest.mock('@canopy/ui-shared/components', (): object => {
  const actual = jest.requireActual<object>('@canopy/ui-shared/components');
  const { REPLAY_BLOCK_CLASS: block } = jest.requireActual<{
    REPLAY_BLOCK_CLASS: string;
  }>('@canopy/ui-shared/lib/replay-privacy');
  return {
    ...actual,
    Tooltip: ({
      label,
      replayBlock,
      children,
    }: {
      label: string;
      replayBlock?: boolean;
      children: ReactNode;
    }): JSX.Element => (
      <span
        data-testid="tooltip"
        data-label={label}
        className={replayBlock === true ? block : undefined}
      >
        {children}
      </span>
    ),
  };
});

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

const NOW = '2026-12-01T00:00:00.000Z';

function bot(botId: BotId, name: string, pins: BotRecord['pins']): BotRecord {
  return {
    botId,
    kind: 'custom',
    name,
    description: null,
    glyph: { kind: 'default' },
    pins,
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: null,
    primaryRevision: 0,
    createdAt: NOW,
    updatedAt: NOW,
    revision: 1,
    deletedAt: null,
  };
}

const OPS = bot('bot_01jdc4xk2m8q7r9s5t6v3w0yaa', 'Ops', [
  { projectId: 'p1', pinnedAt: NOW },
  { projectId: 'p2', pinnedAt: NOW },
]);
const TRIAGE = bot('bot_01jdc4xk2m8q7r9s5t6v3w0yab', 'Triage', [
  { projectId: 'p2', pinnedAt: '2026-12-02T00:00:00.000Z' },
]);

function snapshot(bots: BotRecord[]): BotsSnapshot {
  return { status: 'ready', bots, writable: true };
}

function actions(
  overrides: Partial<BotsSidebarActions> = {},
): BotsSidebarActions {
  return {
    writable: true,
    setPinnedToTop: jest.fn(),
    hideFromSidebar: jest.fn(),
    archive: null,
    showInSidebar: jest.fn(),
    togglePin: jest.fn(),
    unpinFromProject: jest.fn(),
    pendingBotIds: new Set<string>(),
    ...overrides,
  };
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(node: JSX.Element): void {
  act(() => root.render(node));
}

const q = (selector: string): Element | null =>
  container.querySelector(selector);
const tooltipLabel = (scope: ParentNode = container): string | null =>
  scope.querySelector('[data-testid="tooltip"]')?.getAttribute('data-label') ??
  null;

const FALLBACK = <span data-testid="fallback">project</span>;

describe("a project's pinned Bot as its icon", () => {
  it('keeps the project icon when no Bot is pinned or Bots are unavailable', () => {
    render(
      <BotsProjectGlyph
        snapshot={snapshot([OPS])}
        projectId="p3"
        fallback={FALLBACK}
      />,
    );
    expect(q('[data-testid="fallback"]')).not.toBeNull();
    expect(q('[data-testid$="-bot-glyph"]')).toBeNull();
    render(
      <BotsProjectGlyph
        snapshot={{ status: 'unavailable' }}
        projectId="p1"
        fallback={FALLBACK}
      />,
    );
    expect(q('[data-testid="fallback"]')).not.toBeNull();
  });

  it('shows the pinned Bot in place of the icon, named on hover, and is not a link', () => {
    render(
      <BotsProjectGlyph
        snapshot={snapshot([OPS])}
        projectId="p1"
        fallback={FALLBACK}
      />,
    );
    expect(q('[data-testid="fallback"]')).toBeNull();
    const icon = q('[data-testid="sidebar-project-p1-bot-glyph"]');
    expect(icon?.className).toContain('h-4 w-4');
    expect(tooltipLabel()).toBe('Ops Bot');
    // The Bot's name is the person's own text: session replay never records
    // the hover bubble.
    expect(
      q('[data-testid="tooltip"]')?.classList.contains(REPLAY_BLOCK_CLASS),
    ).toBe(true);
    expect(q('a, button, [role="link"]')).toBeNull();
  });

  it('names every pinned Bot, oldest pin first, and shows the first', () => {
    render(
      <BotsProjectGlyph
        snapshot={snapshot([TRIAGE, OPS])}
        projectId="p2"
        fallback={FALLBACK}
      />,
    );
    expect(tooltipLabel()).toBe('Ops, Triage Bots');
  });

  const DESKTOP: CanopyCapabilities = {
    localExecution: true,
    terminalPty: true,
    fileSystemAccess: 'read-write',
    voice: true,
    settingsScope: 'full',
    pipelines: 'execute',
    routing: 'in-memory',
    overviewNotifications: true,
    workspaceReordering: true,
    worktreeReordering: true,
    itemGrouping: true,
    worktreePinning: true,
    workspaceSettings: 'full',
    workspaceRemoval: 'archive',
    worktreeRemoval: 'archive',
    worktreeRetention: 'archive-or-delete',
    workspaceMoveToOrganization: true,
    worktreeCreation: true,
    worktreeMetadata: true,
    worktreeBranching: true,
    scriptActions: true,
  };

  // A header that cannot be reordered draws its own badge instead of the drag
  // handle; both must show the pinned Bot (review finding on CAN-8938).
  it.each([
    ['can be reordered', true],
    ['cannot be reordered', false],
  ])('shows on a project header that %s', (_label, reorderable) => {
    const onReorder = reorderable ? jest.fn() : undefined;
    render(
      <SidebarSurface
        variant="drawer"
        chrome="navigation-only"
        contentState="ready"
        capabilities={DESKTOP}
        snapshot={{
          workspaces: [
            { localId: 'p1', name: 'Alpha', type: 'single-repo', order: 0 },
            { localId: 'p3', name: 'Gamma', type: 'single-repo', order: 1 },
          ],
          worktrees: [],
          standaloneChats: [],
        }}
        selection={null}
        onSelect={(): void => undefined}
        onReorderWorkspaces={onReorder}
        onReorderWorktrees={onReorder}
        renderWorkspaceIcon={(workspaceLocalId, fallback) => (
          <BotsProjectGlyph
            snapshot={snapshot([OPS])}
            projectId={workspaceLocalId}
            fallback={fallback}
          />
        )}
      />,
    );
    expect(q('[data-testid="sidebar-project-p1-bot-glyph"]')).not.toBeNull();
    expect(tooltipLabel()).toBe('Ops Bot');
    // The project with no pin keeps its own badge.
    expect(q('[data-testid="sidebar-project-p3-bot-glyph"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-testid="workspace-kind-badge"]'),
    ).toHaveLength(1);
  });
});

describe("the project menu's Unpin rows", () => {
  it('lists nothing when no Bot is pinned to the project', () => {
    expect(
      botsProjectUnpinMenuItems({
        snapshot: snapshot([OPS]),
        projectId: 'p3',
        actions: actions(),
      }),
    ).toEqual([]);
    render(
      <BotsProjectUnpinMenuItems
        snapshot={snapshot([OPS])}
        projectId="p3"
        actions={actions()}
        onSelect={jest.fn()}
      />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('lists one row per pinned Bot and unpins that Bot from this project only', () => {
    const a = actions();
    const items = botsProjectUnpinMenuItems({
      snapshot: snapshot([TRIAGE, OPS]),
      projectId: 'p2',
      actions: a,
    });
    expect(items.map((item) => item.label)).toEqual([
      'Unpin Ops Bot',
      'Unpin Triage Bot',
    ]);
    expect(items.map((item) => item.separatorBefore)).toEqual([true, false]);
    expect(items.every((item) => item.disabled === false)).toBe(true);
    items[1]?.onSelect?.();
    expect(a.unpinFromProject).toHaveBeenCalledTimes(1);
    expect(a.unpinFromProject).toHaveBeenCalledWith(TRIAGE, 'p2');
  });

  it("masks each row's Bot name in session replay", () => {
    render(
      <BotsProjectUnpinMenuItems
        snapshot={snapshot([TRIAGE, OPS])}
        projectId="p2"
        actions={actions()}
        onSelect={jest.fn()}
      />,
    );
    for (const name of ['Ops', 'Triage']) {
      const label = [
        ...container.querySelectorAll(`.${REPLAY_MASK_CLASS}`),
      ].find((node) => node.textContent === `Unpin ${name} Bot`);
      expect(label).toBeDefined();
    }
    // Nothing outside a masked label carries a name.
    const unmasked = container.cloneNode(true);
    if (unmasked instanceof Element) {
      for (const node of unmasked.querySelectorAll(`.${REPLAY_MASK_CLASS}`)) {
        node.remove();
      }
      expect(unmasked.textContent).not.toMatch(/Ops|Triage/);
      expect(unmasked.innerHTML).not.toMatch(/Ops|Triage/);
    }
  });

  it('disables a row while its Bot has a write in flight or writes are off', () => {
    const pending = botsProjectUnpinMenuItems({
      snapshot: snapshot([OPS]),
      projectId: 'p1',
      actions: actions({ pendingBotIds: new Set([OPS.botId]) }),
    });
    expect(pending[0]?.disabled).toBe(true);
    expect(pending[0]?.tooltip).toBe('Saving this change');
    const readOnly = botsProjectUnpinMenuItems({
      snapshot: snapshot([OPS]),
      projectId: 'p1',
      actions: actions({ writable: false }),
    });
    expect(readOnly[0]?.disabled).toBe(true);
  });
});
