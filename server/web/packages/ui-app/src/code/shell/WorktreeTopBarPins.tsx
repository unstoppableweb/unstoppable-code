'use client';

import type { JSX } from 'react';
import {
  HeaderActionButton,
  LoadingSpinner,
} from '@canopy/ui-shared/components';
import { PlayIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { HEADER_PRIORITY } from '../pull-requests/PullRequestActions';

export interface WorktreeTopBarPinnedAction {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly target: string;
  readonly shortcut?: string;
  readonly running: boolean;
  readonly pending?: boolean;
  readonly onRun: () => void;
}

function PinTooltip({ pin }: { pin: WorktreeTopBarPinnedAction }): JSX.Element {
  return (
    <span className="flex flex-col gap-0.5">
      <span>
        {pin.running ? `${pin.label} is running` : `Run ${pin.label}`}
      </span>
      <code className={`${REPLAY_BLOCK_CLASS} font-mono fg-secondary`}>
        {pin.command}
      </code>
      <span className="fg-secondary">Runs in {pin.target}</span>
      {pin.shortcut !== undefined && (
        <span className="fg-secondary">Shortcut {pin.shortcut}</span>
      )}
    </span>
  );
}

function pinAccessibleName(pin: WorktreeTopBarPinnedAction): string {
  return pin.running ? `Show running ${pin.label}` : `Run ${pin.label}`;
}

function PinGlyph({ pin }: { pin: WorktreeTopBarPinnedAction }): JSX.Element {
  return pin.running || pin.pending === true ? (
    <LoadingSpinner decorative className="shrink-0" />
  ) : (
    <PlayIcon size="sm" className="shrink-0" aria-hidden="true" />
  );
}

export function WorktreeTopBarPins({
  pins,
}: {
  pins: readonly WorktreeTopBarPinnedAction[];
}): JSX.Element | null {
  if (pins.length === 0) return null;
  return (
    <div
      data-testid="worktree-top-pins"
      className={`${HEADER_PRIORITY.pins} electron-no-drag items-center gap-1`}
    >
      {pins.map((pin) => {
        const state = pin.running
          ? 'running'
          : pin.pending === true
            ? 'pending'
            : 'idle';
        const run = (): void => {
          if (pin.pending !== true) pin.onRun();
        };
        return (
          <div
            key={pin.id}
            data-testid="worktree-top-pin"
            data-pin-id={pin.id}
            data-state={state}
            className="electron-no-drag flex items-center"
          >
            <span
              data-pin-variant="labelled"
              className={HEADER_PRIORITY.pinLabels}
            >
              <HeaderActionButton
                tone="neutral"
                data-testid="worktree-top-pin-labelled"
                aria-label={pinAccessibleName(pin)}
                aria-busy={pin.pending === true}
                tooltipLabel={<PinTooltip pin={pin} />}
                onClick={run}
              >
                <PinGlyph pin={pin} />
                <span className="max-w-32 truncate">{pin.label}</span>
              </HeaderActionButton>
            </span>
            <span
              data-pin-variant="compact"
              className={HEADER_PRIORITY.pinCompact}
            >
              <HeaderActionButton
                tone="neutral"
                iconOnly
                data-testid="worktree-top-pin-compact"
                aria-label={pinAccessibleName(pin)}
                aria-busy={pin.pending === true}
                tooltipLabel={<PinTooltip pin={pin} />}
                onClick={run}
              >
                <PinGlyph pin={pin} />
              </HeaderActionButton>
            </span>
          </div>
        );
      })}
    </div>
  );
}
