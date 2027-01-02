import { useState, type JSX } from 'react';
import {
  deriveWorktreeMenuItems,
  SidebarRowFrame,
  type WorktreeMenuCallbacks,
} from '@canopy/ui-app';
import {
  WorktreeActionsMenu,
  WorktreeRow,
  type WorktreeDirectAction,
  type WorktreeRowPrStatus,
} from '@canopy/ui-shared/components';
import {
  ArchiveBoxIcon,
  PinFilledIcon,
  PinIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { BotCreatorMark } from '@canopy/ui-shared/components/bots';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { WorkEntryAutoDeleteRowState } from '@canopy/protocol';
import { SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;

const MENU_CALLBACKS: WorktreeMenuCallbacks = {
  onTogglePinnedRequested: noop,
  onSetLabelRequested: noop,
  onBranchInfoRequested: noop,
  onLaunchRequested: noop,
  onDispatchPipelineRequested: noop,
  onCreateBranchRequested: noop,
  onToggleHiddenRequested: noop,
  onRemovalRequested: noop,
};

const TITLES = {
  short: 'Fix login',
  long: 'Refactor the session cache so reconnects keep their place',
} as const;

const BOTS: Readonly<Record<'none' | 'robot' | 'box', BotGlyph | null>> = {
  none: null,
  robot: { kind: 'default' },
  box: {
    kind: 'icon',
    name: 'boxes',
    color: { kind: 'theme', key: 'categorical-2' },
  },
};

const STATUSES = ['idle', 'spinner', 'unread'] as const;
const ARCHIVES = ['none', 'archive', 'archive + dot'] as const;

const AUTO_DELETE: Readonly<
  Record<'archive' | 'archive + dot', WorkEntryAutoDeleteRowState>
> = {
  archive: { mode: 'archive', state: 'armed', origin: 'archive-on-merge' },
  'archive + dot': {
    mode: 'archive',
    state: 'awaiting-branch-confirmation',
    unmergedBranches: ['feat/session-cache'],
  },
};

const PR_STATES: readonly {
  readonly key: string;
  readonly status: WorktreeRowPrStatus | undefined;
}[] = [
  { key: 'no PR', status: undefined },
  { key: 'PR open', status: { state: 'open', label: 'PR #1234' } },
  {
    key: 'checks failing',
    status: { state: 'open', label: 'PR #1234', ciStatus: 'failing' },
  },
  {
    key: 'changes requested',
    status: {
      state: 'open',
      label: 'PR #1234',
      reviewStatus: 'changes_requested',
    },
  },
  { key: 'draft', status: { state: 'draft', label: 'PR #1234' } },
  {
    key: 'approved',
    status: { state: 'open', label: 'PR #1234', reviewStatus: 'approved' },
  },
  {
    key: 'conflicts',
    status: { state: 'open', label: 'PR #1234', hasConflicts: true },
  },
  {
    key: 'merge queue',
    status: {
      state: 'open',
      label: 'PR #1234',
      inMergeQueue: true,
      mergeQueuePosition: 2,
    },
  },
  { key: 'closed', status: { state: 'closed', label: 'PR #1234' } },
  { key: 'merged', status: { state: 'merged', label: 'PR #1234' } },
];

interface Combination {
  readonly id: string;
  readonly label: string;
  readonly title: keyof typeof TITLES;
  readonly bot: keyof typeof BOTS;
  readonly status: (typeof STATUSES)[number];
  readonly pr: (typeof PR_STATES)[number];
  readonly archive: (typeof ARCHIVES)[number];
  readonly diff: boolean;
  readonly pinned: boolean;
}

const COMBINATIONS: readonly Combination[] = (() => {
  const all: Combination[] = [];
  for (const [titleIndex, title] of (['short', 'long'] as const).entries()) {
    for (const [botIndex, bot] of (
      ['none', 'robot', 'box'] as const
    ).entries()) {
      for (const [prIndex, pr] of PR_STATES.entries()) {
        for (const [archiveIndex, archive] of ARCHIVES.entries()) {
          const status =
            STATUSES[(titleIndex + botIndex + prIndex) % STATUSES.length];
          const diff = (archiveIndex + prIndex + botIndex) % 2 === 0;
          const pinned = (archiveIndex + prIndex + titleIndex) % 3 === 0;
          all.push({
            id: `${title}-${bot}-${prIndex}-${archiveIndex}`,
            label: [
              title,
              bot,
              status,
              pr.key,
              archive,
              diff ? '+/−' : 'no diff',
              pinned ? 'pinned' : 'not pinned',
            ].join(' · '),
            title,
            bot,
            status,
            pr,
            archive,
            diff,
            pinned,
          });
        }
      }
    }
  }
  return all;
})();

function rowActions(combination: Combination): {
  node: JSX.Element;
  buttonCount: number;
} {
  const menu = deriveWorktreeMenuItems(
    {
      subject: 'worktree',
      label: TITLES[combination.title],
      branch: `lab/${combination.id}`,
      hidden: false,
      pinned: combination.pinned,
      done: false,
      launchAvailable: false,
      launchRunning: false,
      pipelineAvailable: false,
      splitPrEligible: false,
      splitPrLocked: false,
      splitPrBlockers: [],
      addRepositoryAvailable: false,
      hasActiveSession: combination.status === 'spinner',
      removalLockedBySplitPr: false,
      renameLabelAction: true,
    },
    {
      pipelines: 'execute',
      removal: { behavior: 'archive', presentation: 'archive' },
    },
    MENU_CALLBACKS,
  );
  const hoverActions: readonly WorktreeDirectAction[] = [
    {
      key: 'pin',
      icon: combination.pinned ? PinFilledIcon : PinIcon,
      label: combination.pinned ? 'Unpin' : 'Pin',
      onSelect: noop,
      tone: 'neutral',
      visibility: 'fine-pointer',
    },
    {
      key: 'archive',
      icon: ArchiveBoxIcon,
      label: 'Archive',
      onSelect: noop,
      tone: 'neutral',
      visibility: 'fine-pointer',
    },
  ];
  return {
    node: (
      <WorktreeActionsMenu
        items={menu.items}
        directActions={hoverActions}
        hideTriggerForFinePointer
        accessibleLabel={`Actions for ${TITLES[combination.title]}`}
      />
    ),
    buttonCount: hoverActions.length,
  };
}

function CombinationRow({
  combination,
  width,
  selected,
  onSelect,
}: {
  readonly combination: Combination;
  readonly width: 'narrow' | 'wide';
  readonly selected: boolean;
  readonly onSelect: () => void;
}): JSX.Element {
  const actions = rowActions(combination);
  const glyph = BOTS[combination.bot];
  return (
    <div
      className="sidebar-instant-interactions min-w-0"
      data-lab-combination={combination.id}
      data-lab-width={width}
    >
      <SidebarRowFrame variant="bare" selected={selected} onClick={onSelect}>
        <WorktreeRow
          branchLabel={TITLES[combination.title]}
          branchName={`lab/${combination.id}`}
          worktreeId={
            combination.title === 'long'
              ? 'ocelot-session-cache-reconnect-refactor'
              : 'ocelot'
          }
          textScale="sidebar"
          statusModel="focused"
          selected={selected}
          uiStatus={combination.status === 'spinner' ? 'working' : 'idle'}
          isStreaming={combination.status === 'spinner'}
          hasUnread={combination.status === 'unread'}
          {...(combination.pr.status === undefined
            ? {}
            : { lastKnownPrStatus: combination.pr.status })}
          {...(combination.diff
            ? { diffStats: { insertions: 104, deletions: 4 } }
            : {})}
          {...(combination.archive === 'none'
            ? {}
            : {
                autoDelete: AUTO_DELETE[combination.archive],
                onAutoDeleteActivate: noop,
              })}
          {...(glyph === null
            ? {}
            : {
                creatorSlot: (
                  <BotCreatorMark
                    glyph={glyph}
                    name="Research Bot"
                    copy={{
                      open: 'Open',
                      description: 'Research Bot created this.',
                      stopLabel: 'Stop monitoring',
                      stopError: null,
                    }}
                    onOpen={noop}
                  />
                ),
              })}
          pinnedToTop={combination.pinned}
          archiveAfterPin
          actionChipSlot={actions.node}
          actionChipButtonCount={actions.buttonCount}
          dataTestId={`lab-trailing-row-${width}-${combination.id}`}
        />
      </SidebarRowFrame>
    </div>
  );
}

const WIDTHS = [
  { key: 'narrow', className: 'w-58' },
  { key: 'wide', className: 'w-90' },
] as const;

export function WorktreeRowTrailingSpecimen(): JSX.Element {
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <SpecimenPanel
      title="Trailing cluster"
      hint="Compact rows: short and long titles; no Bot, robot or box Bot; no PR or each pull request state; no archive badge, archive, or archive waiting on an answer. Idle, working and unread states, pins and line changes cycle through them. Click to select, hover to reveal actions."
    >
      <div className="flex flex-col gap-3">
        {COMBINATIONS.map((combination) => (
          <div key={combination.id} className="flex flex-col gap-1">
            <p className="text-2xs fg-tertiary">{combination.label}</p>
            <div className="flex items-start gap-4">
              {WIDTHS.map((width) => (
                <div key={width.key} className={`${width.className} shrink-0`}>
                  <CombinationRow
                    combination={combination}
                    width={width.key}
                    selected={selected === `${width.key}-${combination.id}`}
                    onSelect={(): void =>
                      setSelected(`${width.key}-${combination.id}`)
                    }
                  />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </SpecimenPanel>
  );
}
