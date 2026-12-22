'use client';

import { useState, type JSX, type ReactNode } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { SlackInterestAgent } from '@canopy/protocol/remote-control/slack-interest-terms';
import { useSlackInterestTerms } from '@canopy/app-state';
import {
  DialogModal,
  OrchestratorInstructionsPanel,
  OrchestratorRetentionCard,
  OrchestratorSettingsFooter,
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

export type OrchestratorSettingsTab =
  | 'defaults'
  | 'instructions'
  | 'slack'
  | 'triggers'
  /** No tab of its own: schedules are in Triggers, so this opens Triggers. */
  | 'schedules'
  | 'advanced';
type SettingsTab = OrchestratorSettingsTab;

/**
 * The settings dialog of a Bot (BOTS-26): the Orchestrator's, generalized.
 * The default Bot keeps its fixed title (D3); a custom Bot's settings name
 * the Bot, show its identity on the first tab and add Delete under Advanced.
 */
export interface OrchestratorSettingsModalProps {
  readonly onClose: () => void;
  /** The dialog title; the default Bot's fixed name when absent. */
  readonly title?: string;
  /**
   * The tabs shown, in order; all when absent. Slack shows only while the
   * host serves the agent's terms and Slack is enabled there.
   */
  readonly sections?: readonly SettingsTab[];
  /**
   * The tab the dialog opens on. The first tab when absent, or when it names
   * a tab this dialog doesn't show.
   */
  readonly initialTab?: SettingsTab;
  /** The first tab's label; "Defaults" when absent. */
  readonly defaultsLabel?: string;
  /** An action above the instructions editor ("Insert orchestration guidance"). */
  readonly instructionsAction?: ReactNode;
  /**
   * A custom Bot's Triggers tab (CAN-10216), given the Slack settings to
   * show as its first tab, or `null` when there are none (CAN-10305).
   * Absent, Triggers shows only Slack, and only with `slackPlacement`
   * `'triggers'`.
   */
  readonly triggers?: (slack: ReactNode | null) => ReactNode;
  /**
   * Where the Slack settings show: their own tab (the Orchestrator, and a
   * Bot without a Triggers tab), or inside Triggers (a custom Bot's
   * editable settings, CAN-10305). Their own tab when absent.
   */
  readonly slackPlacement?: 'tab' | 'triggers';
  /**
   * A custom Bot's schedules (CAN-10513), shown in Triggers before what
   * `triggers` renders (CAN-10653: there is no Schedules tab).
   */
  readonly schedules?: () => ReactNode;
  /** More under Advanced, after retention (a custom Bot's Delete). */
  readonly advancedExtra?: ReactNode;
  /**
   * The agent whose Slack interest terms the Slack tab lists (CAN-9847).
   * Absent, no Slack tab.
   */
  readonly slackAgent?: SlackInterestAgent;
  readonly testIdPrefix: string;
  /** Host catalogs and preference controls, without any dialog chrome. */
  readonly defaults: ReactNode;
  readonly loading?: ReactNode;
  readonly contentReady?: boolean;
  /** Preserve the existing compact flow and stacked form presentations. */
  readonly formLayout: 'stack' | 'flow';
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
  readonly onAutoArchiveDaysChange: (value: number) => void;
  readonly showSave: boolean;
  readonly saveDisabled: boolean;
  readonly saving: boolean;
  readonly onSave: () => void;
  readonly error?: ReactNode;
  readonly footerError?: ReactNode;
  /**
   * How many workflows run in this Bot (BOTS-15), from the host's
   * workflows-by-Bot feed. Omitted while Bots are off; none shows no line.
   */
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

/** The Orchestrator dialog has one UX; adapters retain their save semantics. */
export function OrchestratorSettingsModal({
  onClose,
  title = ORCHESTRATOR_LABEL,
  sections,
  initialTab,
  defaultsLabel,
  instructionsAction,
  triggers,
  schedules,
  slackPlacement = 'tab',
  advancedExtra,
  slackAgent,
  testIdPrefix: prefix,
  defaults,
  loading,
  contentReady = true,
  formLayout,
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
  const sectionsLabel = `${title} settings sections`;
  const sectionsLabelId = `${prefix}-settings-sections-label`;
  // No read when this dialog can't show the Slack tab.
  const slack = useSlackInterestTerms(
    sections === undefined || sections.includes('slack')
      ? slackAgent
      : undefined,
  );
  // Not yet listening, the tab is only its connection row: without a host
  // that supplies one, it would be a dead end.
  const connectionSlot = useSlackConnectionSlot();
  const slackShown =
    slack.view.status !== 'hidden' &&
    (slack.view.status !== 'notListening' || connectionSlot !== null);
  // The one place Slack's placement is decided (CAN-10305): its own tab, or
  // inside Triggers, which then shows even without trigger sources (the
  // release flag off) so Slack is never lost.
  const slackInTriggers = slackPlacement === 'triggers' && slackShown;
  const tabs = TABS.filter(
    (tab) =>
      (sections === undefined || sections.includes(tab.id)) &&
      (tab.id !== 'triggers' ||
        triggers !== undefined ||
        schedules !== undefined ||
        slackInTriggers) &&
      (tab.id !== 'slack' || (slackPlacement === 'tab' && slackShown)),
  ).map((tab) =>
    tab.id === 'defaults' && defaultsLabel !== undefined
      ? { ...tab, label: defaultsLabel }
      : tab,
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
        testIdPrefix={prefix}
      />
    );
  const workflows =
    workflowCount > 0 ? (
      <p
        className="text-s fg-secondary"
        data-testid={`${prefix}-settings-workflows`}
      >
        {BOTS_COPY.workflowCountInBot(workflowCount, ORCHESTRATOR_LABEL)}
      </p>
    ) : null;
  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      // A custom Bot's name is user-authored, so session replay masks it.
      title={named ? <span className={REPLAY_MASK_CLASS}>{title}</span> : title}
      titleId={`${prefix}-settings-title`}
      maxWidth="2xl"
      minHeight="28rem"
      dataTestId={`${prefix}-settings-modal`}
      trapFocus
    >
      {named ? (
        <span id={sectionsLabelId} hidden className={REPLAY_MASK_CLASS}>
          {sectionsLabel}
        </span>
      ) : null}
      <TabBar
        items={tabs.map((tab) => ({
          ...tab,
          dataTestId: `${prefix}-settings-tab-${tab.id}`,
        }))}
        value={activeTab}
        onChange={(next): void => setActiveTab(next)}
        label={sectionsLabel}
        labelledBy={named ? sectionsLabelId : undefined}
        density="compact"
        inset="dialog"
      />
      <div
        className={`flex-1 p-6 ${activeTab === 'instructions' ? 'flex min-h-0 flex-col gap-3' : 'overflow-y-auto'}`}
      >
        {loading}
        {contentReady && activeTab === 'defaults' ? (
          workflows === null ? (
            defaults
          ) : (
            <Stack gap="section">
              {workflows}
              {defaults}
            </Stack>
          )
        ) : null}
        {contentReady && activeTab === 'instructions' && instructionsAction
          ? instructionsAction
          : null}
        {contentReady && activeTab === 'instructions'
          ? (instructionsError ?? (
              <OrchestratorInstructionsPanel
                value={instructions}
                onChange={onInstructionsChange}
                disabled={instructionsLoading}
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
            <OrchestratorRetentionCard
              retentionDays={retentionDays}
              onRetentionDaysChange={onRetentionDaysChange}
              maxDays={MAX_DAYS}
              fallbackRetentionDays={DEFAULT_DAYS}
              autoArchiveEnabled={autoArchiveEnabled}
              autoArchiveDays={autoArchiveDays}
              fallbackAutoArchiveDays={DEFAULT_DAYS}
              onAutoArchiveEnabledChange={onAutoArchiveEnabledChange}
              onAutoArchiveDaysChange={onAutoArchiveDaysChange}
              autoArchiveDaysLabel={formLayout === 'flow' ? 'days' : undefined}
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
      </div>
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
    </DialogModal>
  );
}
