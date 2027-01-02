import type { JSX } from 'react';
import type { PrPickerOption } from '@/stores/navigationStore';
import {
  DialogModal,
  KeyHintFooter,
  PickerSearchList,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionTrailing,
  PullRequestStateBadge,
} from '@canopy/ui-shared/components';
import { pickerKeyHints } from '@canopy/ui-shared/lib/shortcuts';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { openUrlExternally } from './openUrlExternally';
import { prPickerOptionMatches } from './prPickerModel';

interface PrPickerProps {
  options: PrPickerOption[];
  onClose: () => void;
}

function optionLabel(option: PrPickerOption): string {
  return `${option.repoName} #${option.prNumber}`;
}

export function PrPicker({ options, onClose }: PrPickerProps): JSX.Element {
  function optionKey(option: PrPickerOption): string {
    return option.pairedKey === undefined
      ? `${option.repoId}-${option.prNumber}`
      : `paired-${options.indexOf(option)}`;
  }
  function optionTestId(option: PrPickerOption): string {
    return `pr-picker-option-${optionKey(option)}`;
  }
  const content = (option: PrPickerOption): string | undefined =>
    option.pairedKey === undefined ? undefined : POSTHOG_REPLAY_BLOCK_CLASS;

  function chooseOption(option: PrPickerOption): void {
    openUrlExternally(option.prUrl);
    onClose();
  }

  return (
    <DialogModal
      onClose={onClose}
      title="Open pull request"
      titleId="pr-picker-title"
      placement="top"
      maxWidth="2xl"
      inset="flush"
      headerBorder={false}
      scrollableBody={false}
      dataTestId="pr-picker"
    >
      <div className="flex min-h-0 flex-1 flex-col px-4 pb-2">
        <PickerSearchList
          items={options}
          getKey={optionKey}
          getLabel={optionLabel}
          filter={prPickerOptionMatches}
          renderItem={(option) => (
            <>
              <PickerOptionContent>
                <PickerOptionLabel
                  meta={
                    <span className={content(option)}>#{option.prNumber}</span>
                  }
                >
                  <span className={content(option)}>{option.repoName}</span>
                </PickerOptionLabel>
                <PickerOptionDescription>
                  <span className={content(option)}>{option.prTitle}</span>
                </PickerOptionDescription>
              </PickerOptionContent>
              <PickerOptionTrailing>
                <PullRequestStateBadge state={option.prState} />
              </PickerOptionTrailing>
            </>
          )}
          onPick={chooseOption}
          onEscape={onClose}
          searchLabel="Search pull requests"
          placeholder="Search pull requests…"
          listLabel="Pull requests"
          emptyLabel="No pull requests found"
          listMaxHeight="lg"
          searchTestId="pr-picker-input"
          optionTestId={optionTestId}
        />
      </div>
      <KeyHintFooter hints={pickerKeyHints('open')} />
    </DialogModal>
  );
}
