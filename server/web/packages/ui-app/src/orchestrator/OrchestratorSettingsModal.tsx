'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { SlackInterestAgent } from '@canopy/protocol/remote-control/slack-interest-terms';
import { useSlackInterestTerms } from '@canopy/app-state';
import {
  DialogModal,
  type DialogPlacement,
  OverlayScrollArea,
  OrchestratorInstructionsPanel,
  OrchestratorRetentionCard,
  OrchestratorSettingsFooter,
  Stack,
  ListRow,
  Divider,
} from '@canopy/ui-shared/components';
import { ChevronRightIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_TRIGGERS_COPY, BOTS_COPY } from '../bots/bots-copy';
import {
  SLACK_INTEREST_COPY,
  SlackInterestTermsPanel,
} from './SlackInterestTermsPanel';
import { useSlackConnectionSlot } from './slack-connection-slot';
import { InsertOrchestrationGuidance } from './InsertOrchestrationGuidance';
import { useOrchestratorName } from './OrchestratorName';

export type OrchestratorSettingsTab =
  | 'defaults'
  | 'instructions'
  | 'slack'
  | 'triggers'
  | 'schedules'
  | 'advanced';
type SettingsTab = OrchestratorSettingsTab;

export interface OrchestratorSettingsModalProps {
  readonly onClose: () => void;
  readonly onSheetClose?: () => void;
  readonly title?: string;
  readonly titleIcon?: ReactNode;
  readonly readOnly?: boolean;
  readonly sections?: readonly SettingsTab[];
  readonly initialTab?: SettingsTab;
  readonly showInstructionsGuidance?: boolean;
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  readonly slackPlacement?: 'tab' | 'triggers';
  readonly schedules?: () => ReactNode;
  readonly advancedSettings?: ReactNode;
  readonly advancedExtra?: ReactNode;
  readonly slackAgent?: SlackInterestAgent;
  readonly testIdPrefix: string;
  readonly defaults: ReactNode;
  readonly defaultsFooter?: ReactNode;
  readonly placement?: DialogPlacement;
  readonly loading?: ReactNode;
  readonly contentReady?: boolean;
  readonly formLayout: 'stack' | 'flow';
  readonly instructions: string;
  readonly savedInstructions: string;
  readonly onInstructionsChange: (value: string) => void;
  readonly instructionsLoading?: boolean;
  readonly instructionsError?: ReactNode;
  readonly instructionsPlaceholder: string;
  readonly retentionDays: number;
  readonly onRetentionDaysChange: (value: number) => void;
  readonly autoArchiveEnabled: boolean;
  readonly onAutoArchiveEnabledChange: (value: boolean) => void;
  readonly autoArchiveDays: number;
  readonly onAutoArchiveDaysChange: (value: number) => void;
  readonly showSave: boolean;
  readonly saveDisabled: boolean;
  readonly saving: boolean;
  readonly onSave: () => void;
  readonly error?: ReactNode;
  readonly footerError?: ReactNode;
  readonly workflowCount?: number;
}

const TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: 'defaults', label: 'Defaults' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'slack', label: SLACK_INTEREST_COPY.tab },
  { id: 'triggers', label: BOT_TRIGGERS_COPY.tab },
  { id: 'advanced', label: 'Advanced' },
];
const DEFAULT_DAYS = 7;
const MAX_DAYS = 36_500;

export function OrchestratorSettingsModal({
  onClose,
  onSheetClose,
  title = ORCHESTRATOR_LABEL,
  titleIcon,
  readOnly = false,
  sections,
  initialTab,
  showInstructionsGuidance,
  triggers,
  schedules,
  slackPlacement = 'tab',
  advancedSettings,
  advancedExtra,
  slackAgent,
  testIdPrefix: prefix,
  defaults,
  defaultsFooter,
  placement = 'center',
  loading,
  contentReady = true,
  formLayout,
  instructions,
  savedInstructions,
  onInstructionsChange,
  instructionsLoading,
  instructionsError,
  instructionsPlaceholder,
  retentionDays,
  onRetentionDaysChange,
  autoArchiveEnabled,
  onAutoArchiveEnabledChange,
  autoArchiveDays,
  onAutoArchiveDaysChange,
  showSave,
  saveDisabled,
  saving,
  onSave,
  error,
  footerError,
  workflowCount = 0,
}: OrchestratorSettingsModalProps): JSX.Element {
  const named = title !== ORCHESTRATOR_LABEL;
  const orchestratorName = useOrchestratorName();
  const slack = useSlackInterestTerms(
    sections === undefined || sections.includes('slack')
      ? slackAgent
      : undefined,
  );
  const connectionSlot = useSlackConnectionSlot();
  const slackShown =
    slack.view.status !== 'hidden' &&
    (slack.view.status !== 'notListening' ||
      (!readOnly && connectionSlot !== null));
  const slackInTriggers = slackPlacement === 'triggers' && slackShown;
  const tabs = TABS.filter(
    (tab) =>
      (sections === undefined || sections.includes(tab.id)) &&
      (tab.id !== 'triggers' ||
        triggers !== undefined ||
        schedules !== undefined ||
        slackInTriggers) &&
      (tab.id !== 'slack' || (slackPlacement === 'tab' && slackShown)),
  );
  const [chosenTab, setActiveTab] = useState<SettingsTab>(
    (initialTab === 'schedules' ? 'triggers' : initialTab) ??
      tabs[0]?.id ??
      'defaults',
  );
  const activeTab = tabs.some((tab) => tab.id === chosenTab)
    ? chosenTab
    : (tabs[0]?.id ?? 'defaults');
  const slackPanel =
    slackAgent === undefined ? null : (
      <SlackInterestTermsPanel
        agent={slackAgent}
        controls={slack}
        readOnly={readOnly}
        testIdPrefix={prefix}
      />
    );
  const workflows =
    workflowCount > 0 ? (
      <p
        className={`text-s fg-secondary ${orchestratorName === ORCHESTRATOR_LABEL ? '' : REPLAY_MASK_CLASS}`}
        data-testid={`${prefix}-settings-workflows`}
      >
        {BOTS_COPY.workflowCountInBot(workflowCount, orchestratorName)}
      </p>
    ) : null;
  const sheet = tabs.find(
    (section) => section.id === activeTab && section.id !== 'defaults',
  );
  const restoreRetention = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!saving && !showSave) restoreRetention.current = null;
  }, [saving, showSave]);
  const closeSheet = (): void => {
    if (saving) return;
    if (activeTab === 'instructions' && instructions !== savedInstructions)
      onInstructionsChange(savedInstructions);
    if (showSave) restoreRetention.current?.();
    restoreRetention.current = null;
    onSheetClose?.();
    setActiveTab('defaults');
  };
  const rememberRetention = (): void => {
    restoreRetention.current ??= (): void => {
      onRetentionDaysChange(retentionDays);
      onAutoArchiveEnabledChange(autoArchiveEnabled);
      onAutoArchiveDaysChange(autoArchiveDays);
    };
  };
  const sectionsLabelId = prefix + '-settings-sections-label';
  const footer = (
    <>
      {' '}
      {error}
      {showSave && (
        <OrchestratorSettingsFooter
          disabled={saveDisabled}
          label="Save"
          busy={saving}
          onSave={onSave}
          testId={`${prefix}-settings-save`}
          error={footerError}
        />
      )}
    </>
  );
  return (
    <DialogModal
      inset="flush"
      motion="stack-base"
      placement={placement}
      footer={!sheet && defaultsFooter}
      closeButtonDisabled={saving}
      closeOnBackdrop={!saving}
      scrollableBody={false}
      headerBorder={false}
      onClose={onClose}
      title={
        named || titleIcon ? (
          <span
            className={`flex min-w-0 items-center gap-2 ${REPLAY_MASK_CLASS}`}
          >
            {titleIcon}
            <span className="truncate">{title}</span>
          </span>
        ) : (
          title
        )
      }
      titleId={prefix + '-settings-title'}
      maxWidth="md"
      dataTestId={prefix + '-settings-modal'}
      trapFocus
      initialFocus="dialog"
    >
      <OverlayScrollArea
        className="flex-1"
        viewportClassName="overscroll-contain"
        viewportProps={{ 'data-dialog-body': '', inert: saving }}
        contentClassName="px-6 pb-6 pt-2"
        edgeFadeSize={12}
      >
        {loading}
        {contentReady && (
          <Stack gap="group">
            {workflows}
            <div data-testid={prefix + '-settings-tab-defaults'}>
              {defaults}
            </div>
            {tabs.some((tab) => tab.id !== 'defaults') && (
              <Stack gap="inline">
                <Divider />
                <span
                  id={sectionsLabelId}
                  className={`sr-only ${REPLAY_MASK_CLASS}`}
                >
                  {`${title} sections`}
                </span>
                <div
                  role="group"
                  aria-labelledby={sectionsLabelId}
                  className="-mx-4 -mb-4"
                >
                  {tabs
                    .filter((tab) => tab.id !== 'defaults')
                    .map((tab) => (
                      <ListRow
                        key={tab.id}
                        size="lg"
                        shape="dialog"
                        data-testid={prefix + '-settings-tab-' + tab.id}
                        trailing={<ChevronRightIcon size={16} />}
                        onClick={() => setActiveTab(tab.id)}
                      >
                        {tab.label}
                      </ListRow>
                    ))}
                </div>
              </Stack>
            )}
          </Stack>
        )}
      </OverlayScrollArea>
      {!sheet && defaultsFooter === undefined && footer}
      {sheet && (
        <DialogModal
          key={sheet.id}
          title={sheet.label}
          titleId={prefix + '-settings-' + sheet.id + '-title'}
          motion="stack-sheet"
          placement={placement}
          scrollableBody={false}
          retainContentHeight
          maxWidth="md"
          inset="flush"
          trapFocus
          dataTestId={prefix + '-settings-sheet-' + sheet.id}
          closeButtonDisabled={saving}
          closeOnBackdrop={!saving}
          onClose={closeSheet}
        >
          <OverlayScrollArea
            className="flex-1"
            viewportClassName="overscroll-contain"
            viewportProps={{ 'data-dialog-body': '', inert: saving }}
            contentClassName={
              activeTab === 'instructions'
                ? 'flex h-96 min-h-0 flex-col gap-3 p-6'
                : 'p-6'
            }
            edgeFadeSize={12}
          >
            {loading}
            {contentReady &&
              activeTab === 'instructions' &&
              showInstructionsGuidance && (
                <InsertOrchestrationGuidance
                  value={instructions}
                  onChange={onInstructionsChange}
                  disabled={saving || (instructionsLoading ?? false)}
                  testId={prefix + '-insert-guidance'}
                />
              )}
            {contentReady && activeTab === 'instructions'
              ? (instructionsError ?? (
                  <OrchestratorInstructionsPanel
                    value={instructions}
                    onChange={onInstructionsChange}
                    disabled={saving || instructionsLoading}
                    labelId={`${prefix}-claude-md-label`}
                    descriptionId={
                      formLayout === 'stack'
                        ? `${prefix}-claude-md-description`
                        : undefined
                    }
                    testId={`${prefix}-settings-claude-md`}
                    placeholder={instructionsPlaceholder}
                  />
                ))
              : null}
            {contentReady && activeTab === 'slack' ? slackPanel : null}
            {contentReady && activeTab === 'triggers' ? (
              <Stack gap="section">
                {schedules?.()}
                {triggers === undefined
                  ? slackInTriggers
                    ? slackPanel
                    : null
                  : triggers(slackInTriggers ? slackPanel : null)}
              </Stack>
            ) : null}
            {contentReady && activeTab === 'advanced' ? (
              <Stack gap="group">
                {advancedSettings}
                <OrchestratorRetentionCard
                  retentionDays={retentionDays}
                  onRetentionDaysChange={(value) => {
                    rememberRetention();
                    onRetentionDaysChange(value);
                  }}
                  maxDays={MAX_DAYS}
                  fallbackRetentionDays={DEFAULT_DAYS}
                  autoArchiveEnabled={autoArchiveEnabled}
                  autoArchiveDays={autoArchiveDays}
                  fallbackAutoArchiveDays={DEFAULT_DAYS}
                  onAutoArchiveEnabledChange={(value) => {
                    rememberRetention();
                    onAutoArchiveEnabledChange(value);
                  }}
                  onAutoArchiveDaysChange={(value) => {
                    rememberRetention();
                    onAutoArchiveDaysChange(value);
                  }}
                  autoArchiveDaysLabel={
                    formLayout === 'flow' ? 'days' : undefined
                  }
                  testIdPrefix={prefix}
                  surfaceTestId={
                    formLayout === 'stack'
                      ? `${prefix}-settings-retention`
                      : undefined
                  }
                />
                {advancedExtra}
              </Stack>
            ) : null}
          </OverlayScrollArea>
          {footer}
        </DialogModal>
      )}
    </DialogModal>
  );
}
