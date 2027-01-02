'use client';

import { useRef, useState, type JSX, type MouseEvent } from 'react';
import {
  isSameLedgerPipelinePause,
  type LedgerOwnerCandidate,
  type LedgerOwnerPipelineAgent,
} from '@canopy/protocol/canopy-core/core/ledger';
import {
  ledgerOwnerCandidateDescription,
  ledgerOwnerCandidateTitle,
} from '../../lib/ledger-display';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { Skeleton } from '../../primitives/Skeleton';
import { Tooltip } from '../../primitives/Tooltip';
import { Picker } from '../../primitives/Picker';
import {
  PickerFooter,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerSampleOptions,
  PickerState,
  PickerTrigger,
  PickerTriggerChevron,
  type PickerTriggerVariant,
} from '../../primitives/PickerParts';
import { LedgerInPlaceTrigger } from './LedgerInPlaceTrigger';

export interface LedgerOwnerPickerProps {
  ownerName: string;
  ownerActorId: string | null;
  ownerPipelineAgent?: LedgerOwnerPipelineAgent;
  candidates: readonly LedgerOwnerCandidate[];
  status: 'idle' | 'loading' | 'ready' | 'problem';
  onOpen: () => void;
  onSelect: (candidate: LedgerOwnerCandidate | null) => void;
  saving?: boolean;
  disabledReason?: string;
  variant?: PickerTriggerVariant | 'inline';
  'aria-label'?: string;
  'aria-labelledby'?: string;
  triggerLabel?: string;
  triggerTestId?: string;
  id?: string;
}

export function LedgerOwnerPicker({
  ownerName,
  ownerActorId,
  ownerPipelineAgent,
  candidates,
  status,
  onOpen,
  onSelect,
  saving = false,
  disabledReason,
  variant = 'capsule',
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  triggerLabel,
  triggerTestId = 'ledger-owner-picker',
  id,
}: LedgerOwnerPickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const self = candidates.find((candidate) => candidate.isSelf);
  const others = candidates.filter((candidate) => !candidate.isSelf);
  const inlineAriaLabel =
    ariaLabel === undefined ? `Change owner, now ${ownerName}` : ariaLabel;
  const unavailable = disabledReason !== undefined || saving;
  const onTriggerClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (unavailable) return;
    if (!open) onOpen();
    setOpen((previous) => !previous);
  };
  const youSelected =
    ownerActorId === null ||
    (self !== undefined && self.actor.actorId === ownerActorId);
  const currentOwner = candidates.find(
    (candidate) => candidate.actor.actorId === ownerActorId,
  );
  const ownerNamePrivacyClass =
    ownerActorId === null || currentOwner?.actor.kind === 'user'
      ? REPLAY_BLOCK_CLASS
      : REPLAY_MASK_CLASS;
  const withReason = (trigger: JSX.Element): JSX.Element =>
    disabledReason === undefined ? (
      trigger
    ) : (
      <Tooltip
        label={disabledReason}
        clamp={false}
        replayBlock
        allowShrink
        className={variant === 'field' ? 'w-full' : undefined}
      >
        {trigger}
      </Tooltip>
    );
  return (
    <div
      className={
        variant === 'inline' ? 'relative flex min-w-0' : 'relative min-w-0'
      }
    >
      {withReason(
        variant === 'inline' ? (
          <LedgerInPlaceTrigger
            ref={triggerRef}
            id={id}
            aria-disabled={unavailable || undefined}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={inlineAriaLabel}
            data-testid={triggerTestId}
            onClick={onTriggerClick}
          >
            <span className="flex min-w-0 items-center gap-1">
              <span className="shrink-0 fg-tertiary">Owner:</span>
              {triggerLabel === undefined ? (
                <span
                  className={`min-w-0 truncate fg-secondary ${ownerNamePrivacyClass}`}
                >
                  {ownerName}
                </span>
              ) : (
                <span className="min-w-0 truncate fg-secondary">
                  {triggerLabel}
                </span>
              )}
            </span>
          </LedgerInPlaceTrigger>
        ) : (
          <PickerTrigger
            ref={triggerRef}
            id={id}
            variant={variant}
            unavailable={unavailable}
            coarsePointerTarget
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            data-testid={triggerTestId}
            className={
              variant === 'capsule' ? '-mx-2.5' : 'w-full justify-between'
            }
            onClick={onTriggerClick}
          >
            <span
              className={
                triggerLabel === undefined
                  ? `truncate ${ownerNamePrivacyClass}`
                  : 'truncate'
              }
            >
              {triggerLabel ?? ownerName}
            </span>
            <PickerTriggerChevron open={open} variant={variant} />
          </PickerTrigger>
        ),
      )}
      <Picker
        open={open}
        openOnArrowKeys={!unavailable}
        onOpenChange={(next) => {
          if (next && !open) onOpen();
          setOpen(next);
        }}
        anchorRef={triggerRef}
        placement="bottom-left"
        heightLimit={360}
        interaction="menu"
        minimumWidth="17.5rem"
        maximumWidth="22rem"
        data-testid="ledger-owner-menu"
      >
        <PickerOption
          role="menuitemradio"
          aria-checked={youSelected}
          selected={youSelected}
          data-testid="ledger-owner-option-you"
          onClick={() => {
            if (!youSelected) onSelect(self ?? null);
          }}
        >
          <PickerOptionContent>
            <PickerOptionLabel>
              <span className={REPLAY_BLOCK_CLASS}>You</span>
            </PickerOptionLabel>
          </PickerOptionContent>
          <PickerOptionCheck selected={youSelected} />
        </PickerOption>
        {status === 'loading' && (
          <Skeleton loading label="Loading owners">
            <PickerSampleOptions rows={3} leading={false} />
          </Skeleton>
        )}
        {status === 'problem' && (
          <PickerState data-testid="ledger-owner-problem">
            <span className="flex-1">Couldn&apos;t load owners.</span>
            <Button type="button" variant="ghost" size="sm" onClick={onOpen}>
              Try again
            </Button>
          </PickerState>
        )}
        {status === 'ready' && others.length === 0 && (
          <PickerState>No chats or agents to assign yet.</PickerState>
        )}
        {others.map((candidate) => {
          const selected =
            candidate.actor.actorId === ownerActorId &&
            (ownerPipelineAgent === undefined ||
              isSameLedgerPipelinePause(
                ownerPipelineAgent,
                candidate.pipelineAgent,
              ));
          const description = ledgerOwnerCandidateDescription(candidate);
          return (
            <PickerOption
              key={candidate.actor.actorId}
              role="menuitemradio"
              aria-checked={selected}
              selected={selected}
              title={ledgerOwnerCandidateTitle(candidate)}
              data-testid="ledger-owner-option"
              data-owner-kind={candidate.actor.kind}
              data-actor-id={candidate.actor.actorId}
              onClick={() => {
                if (!selected) onSelect(candidate);
              }}
            >
              <PickerOptionContent>
                <PickerOptionLabel>
                  <span
                    className={
                      candidate.actor.kind === 'user'
                        ? REPLAY_BLOCK_CLASS
                        : REPLAY_MASK_CLASS
                    }
                  >
                    {candidate.displayName}
                  </span>
                </PickerOptionLabel>
                {description.length > 0 && (
                  <PickerOptionDescription>
                    {description}
                  </PickerOptionDescription>
                )}
              </PickerOptionContent>
              <PickerOptionCheck selected={selected} />
            </PickerOption>
          );
        })}
        <PickerFooter>
          <p className="px-2 py-1 text-2xs fg-tertiary">
            Assigning this entry does not start the session.
          </p>
        </PickerFooter>
      </Picker>
    </div>
  );
}
