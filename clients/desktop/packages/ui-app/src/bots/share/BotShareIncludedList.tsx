'use client';

import type { JSX } from 'react';
import {
  isSharedWorkflowRoutine,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SHARE_COPY } from '../bots-copy';
import { sharedBotNeededPlugins } from './SharedBotPreview';
import { SharedBotWorkflowRoutineList } from './SharedBotWorkflowRoutineList';
import {
  namesGitHubRepository,
  SharedBotPluginList,
} from './SharedBotPluginList';

export interface BotShareExclusionRow {
  readonly kind: 'plugin' | 'routine';
  /** For a routine: its schedule's id, which keys its row. */
  readonly id?: string;
  readonly label: string;
  readonly reason: keyof typeof BOT_SHARE_COPY.exclusionReason;
  /** Shown instead of the reason when it says more. */
  readonly detail?: string;
}

export interface BotShareIncludedListProps {
  /** The copy Share would send: main's latest preview, as main hashed it. */
  readonly document: SharedBotDocument;
  readonly excluded: readonly BotShareExclusionRow[];
}

/**
 * A routine row by its schedule's id, since two routines may share a name
 * and reason; a plugin notice by what it says.
 */
function exclusionRowKey(row: BotShareExclusionRow): string {
  return row.kind === 'routine' && row.id !== undefined
    ? `routine-${row.id}-${row.reason}`
    : `${row.kind}-${row.label}-${row.reason}-${row.detail ?? ''}`;
}

/**
 * What a shared Bot carries besides its instructions (CAN-9525): its plugins,
 * each by name and source (CAN-9924), its workflow routines, with what each
 * runs and when (CAN-9550), then what stays behind and why. Everything that
 * can be shared is (CAN-10029): there is nothing to tick.
 */
export function BotShareIncludedList({
  document,
  excluded,
}: BotShareIncludedListProps): JSX.Element {
  const plugins = sharedBotNeededPlugins(document);
  const workflows = document.routines.filter(isSharedWorkflowRoutine);
  return (
    <div
      className="flex flex-col gap-3 text-s"
      data-testid="bot-share-included"
    >
      {plugins.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs fg-tertiary">
            {BOT_SHARE_COPY.pluginCount(plugins.length)}
          </span>
          <div
            className="max-h-40 overflow-y-auto overscroll-contain"
            data-testid="bot-share-plugins-scroll"
          >
            <SharedBotPluginList
              plugins={plugins}
              dataTestId="bot-share-plugins"
              rowTestId="bot-share-plugin"
            />
          </div>
          {plugins.some(namesGitHubRepository) && (
            <span
              className="text-xs fg-secondary"
              data-testid="bot-share-plugin-sources-visible"
            >
              {BOT_SHARE_COPY.pluginSourcesVisible}
            </span>
          )}
        </div>
      )}
      {workflows.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs fg-tertiary">
            {BOT_SHARE_COPY.workflowRoutines}
          </span>
          <SharedBotWorkflowRoutineList
            routines={workflows}
            dataTestId="bot-share-workflows"
            rowTestId="bot-share-workflow"
          />
          <span
            className="text-xs fg-secondary"
            data-testid="bot-share-workflow-text-shared"
          >
            {BOT_SHARE_COPY.workflowTextShared}
          </span>
        </div>
      )}
      {excluded.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="bot-share-excluded">
          <span className="text-xs fg-tertiary">
            {BOT_SHARE_COPY.notIncluded}
          </span>
          <ul className="flex flex-col gap-0.5">
            {excluded.map((row) => (
              <li
                key={exclusionRowKey(row)}
                className="flex min-w-0 items-baseline gap-2 fg-tertiary"
                data-testid="bot-share-excluded-row"
                data-kind={row.kind}
                data-reason={row.reason}
              >
                {/* Local skill, plugin, server and routine names: masked in
                    session replay; the reason stays readable. */}
                <span className={`truncate ${REPLAY_MASK_CLASS}`}>
                  {row.label}
                </span>
                {/* The install gate's detail can quote the routine: never
                    recorded. */}
                {row.detail === undefined ? (
                  <span className="text-xs">
                    {BOT_SHARE_COPY.exclusionReason[row.reason]}
                  </span>
                ) : (
                  <span className={`${REPLAY_BLOCK_CLASS} text-xs`}>
                    {row.detail}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
