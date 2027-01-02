'use client';

import { useId, useState, type JSX, type ReactNode } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { SlackInterestAgent } from '@canopy/protocol/remote-control/slack-interest-terms';
import { useSlackInterestTerms } from '@canopy/app-state';
import {
  DialogModal,
  type DialogPlacement,
  OverlayScrollArea,
  OrchestratorInstructionsPanel,
  OrchestratorRetentionRows,
  OrchestratorSettingsFooter,
  SettingsRowsGroup,
  Stack,
  TabBar,
} from '@canopy/ui-shared/components';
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
  readonly onDismiss?: () => void;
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
  readonly placement?: DialogPlacement;
  readonly loading?: ReactNode;
  readonly contentReady?: boolean;
  readonly instructions: string;
  readonly onInstructionsChange: (value: string) => void;
  readonly instructionsLoading?: boolean;
  readonly instructionsError?: ReactNode;
  readonly instructionsPlaceholder: string;
  readonly retentionDays: number;
  readonly onRetentionDaysChange: (value: number) => void;
  readonly autoArchiveEnabled: boolean;
  readonly onAutoArchiveEnabledChange: (value: boolean) => void;
  readonly autoArchiveDays: number;
  readonly retentionLoading?: boolean;
  readonly retentionError?: ReactNode;
  readonly onAutoArchiveDaysChange: (value: number) => void;
  readonly saveDisabled: boolean;
  readonly saving: boolean;
  readonly onSave: () => Promise<SettingsTab | undefined>;
  readonly defaultsFormId?: string;
  readonly error?: ReactNode;
  readonly footerError?: ReactNode;
  readonly overlay?: ReactNode;
  readonly workflowCount?: number;
  readonly workflowBotName?: string;
}

const TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: 'defaults', label: 'General' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'slack', label: SLACK_INTEREST_COPY.tab },
  { id: 'triggers', label: BOT_TRIGGERS_COPY.tab },
  { id: 'advanced', label: 'Advanced' },
];
const DEFAULT_DAYS = 7;
const MAX_DAYS = 36_500;
const PANEL_CLASS = 'px-6 pb-1 pt-4';
const ROWS_PANEL_CLASS = 'px-6';

export function OrchestratorSettingsModal({
  onClose,
  onDismiss = onClose,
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
  placement = 'center',
  loading,
  contentReady = true,
  instructions,
  onInstructionsChange,
  instructionsLoading,
  instructionsError,
  instructionsPlaceholder,
  retentionDays,
  onRetentionDaysChange,
  autoArchiveEnabled,
  onAutoArchiveEnabledChange,
  autoArchiveDays,
  retentionLoading = false,
  retentionError,
  onAutoArchiveDaysChange,
  saveDisabled,
  saving,
  onSave,
  defaultsFormId,
  error,
  footerError,
  overlay,
  workflowCount = 0,
  workflowBotName,
}: OrchestratorSettingsModalProps): JSX.Element {
  const named = title !== ORCHESTRATOR_LABEL;
  const orchestratorName = useOrchestratorName();
  const countedIn = workflowBotName ?? orchestratorName;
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
        className={`text-s fg-secondary ${countedIn === ORCHESTRATOR_LABEL ? '' : REPLAY_MASK_CLASS}`}
        data-testid={`${prefix}-settings-workflows`}
      >
        {BOTS_COPY.workflowCountInBot(workflowCount, countedIn)}
      </p>
    ) : null;
  const id = useId();
  const tabId = (tab: SettingsTab): string => `${id}-tab-${tab}`;
  const panelId = (tab: SettingsTab): string => `${id}-panel-${tab}`;
  const sectionsLabelId = `${prefix}-settings-sections-label`;
  const onDefaults = activeTab === 'defaults';
  const defaultsShown = tabs.some((tab) => tab.id === 'defaults');
  const save = (): void => {
    void onSave().then((problem) => {
      if (problem !== undefined) setActiveTab(problem);
    });
  };
  const body = (tab: SettingsTab): JSX.Element | null => {
    switch (tab) {
      case 'instructions':
        return instructionsError === undefined || instructionsError === null ? (
          <>
            {showInstructionsGuidance ? (
              <InsertOrchestrationGuidance
                value={instructions}
                onChange={onInstructionsChange}
                disabled={saving || (instructionsLoading ?? false)}
                testId={`${prefix}-insert-guidance`}
              />
            ) : null}
            <OrchestratorInstructionsPanel
              value={instructions}
              onChange={onInstructionsChange}
              disabled={saving || instructionsLoading}
              testId={`${prefix}-settings-claude-md`}
              placeholder={instructionsPlaceholder}
            />
          </>
        ) : (
          <>{instructionsError}</>
        );
      case 'slack':
        return slackPanel;
      case 'triggers':
      case 'schedules':
        return (
          <Stack gap="section">
            {schedules?.()}
            {triggers === undefined
              ? slackInTriggers
                ? slackPanel
                : null
              : triggers(slackInTriggers ? slackPanel : null)}
          </Stack>
        );
      case 'advanced':
        return (
          <SettingsRowsGroup surface="compact">
            {advancedSettings}
            {retentionError ?? (
              <OrchestratorRetentionRows
                retentionDays={retentionDays}
                onRetentionDaysChange={onRetentionDaysChange}
                maxDays={MAX_DAYS}
                fallbackRetentionDays={DEFAULT_DAYS}
                autoArchiveEnabled={autoArchiveEnabled}
                autoArchiveDays={autoArchiveDays}
                fallbackAutoArchiveDays={DEFAULT_DAYS}
                onAutoArchiveEnabledChange={onAutoArchiveEnabledChange}
                onAutoArchiveDaysChange={onAutoArchiveDaysChange}
                loading={retentionLoading}
                testIdPrefix={prefix}
              />
            )}
            {advancedExtra}
          </SettingsRowsGroup>
        );
      case 'defaults':
        return null;
    }
  };
  return (
    <DialogModal
      inset="flush"
      placement={placement}
      footer={
        readOnly ? undefined : (
          <OrchestratorSettingsFooter
            disabled={saveDisabled}
            label="Save"
            busy={saving}
            onSave={save}
            onCancel={onClose}
            {...(onDefaults && defaultsFormId !== undefined
              ? { form: defaultsFormId }
              : {})}
            cancelTestId={`${prefix}-settings-cancel`}
            testId={`${prefix}-settings-save`}
          />
        )
      }
      closeButtonDisabled={saving}
      closeOnBackdrop={!saving}
      scrollableBody={false}
      headerBorder={false}
      onClose={onDismiss}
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
      titleId={`${prefix}-settings-title`}
      maxWidth="lg"
      dataTestId={`${prefix}-settings-modal`}
      trapFocus
      initialFocus="dialog"
    >
      {tabs.some((tab) => tab.id !== 'defaults') ? (
        <>
          <span id={sectionsLabelId} className={`sr-only ${REPLAY_MASK_CLASS}`}>
            {`${title} sections`}
          </span>
          <div className="px-6">
            <TabBar<SettingsTab>
              label="Settings sections"
              labelledBy={sectionsLabelId}
              density="compact"
              scrollable
              value={activeTab}
              onChange={setActiveTab}
              items={tabs.map((tab) => ({
                id: tab.id,
                label: tab.label,
                tabId: tabId(tab.id),
                panelId: panelId(tab.id),
                dataTestId: `${prefix}-settings-tab-${tab.id}`,
              }))}
            />
          </div>
        </>
      ) : null}
      <div className="relative flex min-h-70 flex-1 flex-col">
        {defaultsShown ? (
          <div
            className={
              onDefaults
                ? 'flex min-h-0 flex-1 flex-col'
                : 'invisible flex min-h-0 flex-1 flex-col'
            }
          >
            <OverlayScrollArea
              className="flex-1"
              viewportClassName="overscroll-contain"
              viewportProps={{
                ...(onDefaults ? { 'data-dialog-body': '' } : {}),
                id: panelId('defaults'),
                role: 'tabpanel',
                'aria-labelledby': tabId('defaults'),
                inert: saving || !onDefaults,
              }}
              contentClassName={ROWS_PANEL_CLASS}
              edgeFadeSize={12}
            >
              {loading}
              {contentReady ? (
                <Stack gap="item">
                  {workflows}
                  {defaults}
                </Stack>
              ) : null}
            </OverlayScrollArea>
          </div>
        ) : null}
        {onDefaults ? null : (
          <div
            className={
              defaultsShown
                ? 'absolute inset-0 flex flex-col'
                : 'flex min-h-0 flex-1 flex-col'
            }
          >
            <OverlayScrollArea
              key={activeTab}
              className="flex-1"
              viewportClassName="overscroll-contain"
              viewportProps={{
                'data-dialog-body': '',
                id: panelId(activeTab),
                role: 'tabpanel',
                'aria-labelledby': tabId(activeTab),
                inert: saving,
              }}
              contentClassName={
                activeTab === 'instructions'
                  ? `${PANEL_CLASS} flex h-full min-h-0 flex-col gap-3`
                  : activeTab === 'slack'
                    ? PANEL_CLASS
                    : ROWS_PANEL_CLASS
              }
              edgeFadeSize={12}
            >
              {loading}
              {contentReady ? body(activeTab) : null}
            </OverlayScrollArea>
          </div>
        )}
      </div>
      {readOnly ? null : (
        <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">
          {error}
          {footerError}
        </div>
      )}
      {overlay}
    </DialogModal>
  );
}
