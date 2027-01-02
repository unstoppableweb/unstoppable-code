import type { JSX } from 'react';
import { GitDraftIcon, GitForkIcon, GitHubIcon } from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerOptionTrailing,
} from '../primitives/PickerParts';
import { Tooltip } from '../primitives/Tooltip';

export const FORK_PR_DISABLED_TOOLTIP = "Can't create a worktree from a fork";
export const DRAFT_PR_TOOLTIP = 'Draft PR';

export interface PullRequestPickerOptionData {
  number: number;
  title: string;
  authorLogin: string;
  isDraft: boolean;
  isCrossRepo: boolean;
}

export interface PullRequestPickerOptionProps {
  pullRequest: PullRequestPickerOptionData;
  optionKey: string;
  optionId: string;
  testId: string;
  active: boolean;
  selected: boolean;
  onSelect: () => void;
  onActivate: () => void;
}

export function PullRequestPickerOption({
  pullRequest,
  optionKey,
  optionId,
  testId,
  active,
  selected,
  onSelect,
  onActivate,
}: PullRequestPickerOptionProps): JSX.Element {
  const disabled = pullRequest.isCrossRepo;
  const marker = disabled ? 'Fork' : pullRequest.isDraft ? 'Draft' : null;
  const tooltip = disabled
    ? FORK_PR_DISABLED_TOOLTIP
    : pullRequest.isDraft
      ? DRAFT_PR_TOOLTIP
      : null;
  const option = (
    <PickerOption
      role="option"
      id={optionId}
      aria-selected={selected}
      tabIndex={-1}
      disabled={disabled}
      onClick={disabled ? undefined : onSelect}
      onMouseEnter={disabled ? undefined : onActivate}
      data-option-key={disabled ? undefined : optionKey}
      data-testid={testId}
      active={!disabled && active}
      selected={selected}
    >
      <PickerOptionLeading>
        <GitHubIcon />
      </PickerOptionLeading>
      <PickerOptionContent>
        <PickerOptionLabel>{pullRequest.title}</PickerOptionLabel>
        <PickerOptionDescription>
          #{pullRequest.number} ·{' '}
          <span className={REPLAY_BLOCK_CLASS}>{pullRequest.authorLogin}</span>
        </PickerOptionDescription>
      </PickerOptionContent>
      {selected ? (
        <PickerOptionCheck selected />
      ) : (
        marker && (
          <PickerOptionTrailing title={marker} aria-label={marker}>
            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:!h-4 [&>svg]:!w-4">
              {disabled ? <GitForkIcon /> : <GitDraftIcon />}
            </span>
          </PickerOptionTrailing>
        )
      )}
    </PickerOption>
  );
  return (
    <div>
      {tooltip ? (
        <Tooltip
          label={tooltip}
          placement="right"
          tone="inverse"
          className="w-full"
        >
          {option}
        </Tooltip>
      ) : (
        option
      )}
    </div>
  );
}
