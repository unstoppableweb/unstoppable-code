import type { JSX } from 'react';
import { AvatarsSpecimen } from './componentsLabAvatars';
import { OnboardingSpecimen } from './componentsLabOnboarding';
import { ChartsSpecimen } from './componentsLabCharts';
import { ButtonsSpecimen, ListRowSpecimen } from './componentsLabButtons';
import { ChipSection, ContextSection } from './componentsLabMarkers';
import {
  FailureSpecimen,
  NoticeSpecimen,
  ToastSpecimen,
} from './componentsLabFeedback';
import { IconScaleSpecimen } from './componentsLabIcons';
import { DialogsSpecimen, MarkersSpecimen } from './componentsLabGroups';
import {
  FactsSpecimen,
  ReferenceChipsSpecimen,
  SpacingSpecimen,
  TooltipSpecimen,
} from './componentsLabLayout';
import { GAP_ROOT_3C_LAB_ENTRIES } from './componentsLabEntriesGapRoot3C';
import { GAP_ROOT_3A_LAB_ENTRIES } from './componentsLabEntriesGapRoot3A';
import { GAP_ROOT_3D_LAB_ENTRIES } from './componentsLabEntriesGapRoot3D';
import { BOT_HOVER_CARD_LAB_ENTRIES } from './componentsLabEntriesBotHoverCard';
import { ORCHESTRATOR_IDENTITY_LAB_ENTRIES } from './componentsLabEntriesOrchestratorIdentity';
import { GAP_ROOT_3B_LAB_ENTRIES } from './componentsLabEntriesGapRoot3B';
import { AGENT_ACTIVITY_LAB_ENTRIES } from './componentsLabAgentActivity';
import { CHAT_MARKERS_LAB_ENTRIES } from './componentsLabChatMarkers';
import { CHAT_QUEUE_LAB_ENTRIES } from './componentsLabChatQueue';
import { POLISH_BATCH_LAB_ENTRIES } from './componentsLabPolishBatch';
import { DATA_CHOICES_LAB_ENTRIES } from './componentsLabDataChoices';
import { MESSAGING_APPS_LAB_ENTRIES } from './componentsLabMessagingApps';
import { CHAT_SUBAGENTS_LAB_ENTRIES } from './componentsLabChatSubagents';
import { CHAT_TURN_LAB_ENTRIES } from './componentsLabChatTurn';
import { AgentSentSpecimen } from './componentsLabAgentSent';
import { ComposerActionsSpecimen } from './componentsLabComposerActions';
import { AgentAliasModelSpecimen } from './componentsLabAgentAliasModel';
import { ModelSelectionSpecimen } from './componentsLabModelSelection';
import { ModelReplacedSpecimen } from './componentsLabModelReplaced';
import { DisclosuresSpecimen } from './componentsLabDisclosures';
import { HeadingsSpecimen } from './componentsLabHeadings';
import { LoadingSpecimen } from './componentsLabLoading';
import { KeyCapsSpecimen } from './componentsLabKeyCaps';
import { ActivityCardSpecimen } from './componentsLabActivityCard';
import { ProxyPinSpecimen } from './componentsLabProxyPin';
import { FOUNDATION_LAB_ENTRIES } from './componentsLabFoundations';
import { FORMS_LAB_ENTRIES } from './componentsLabForms';
import { REGROUPED_LAB_ENTRIES } from './componentsLabRegrouped';
import { ColorSwatchesSpecimen } from './componentsLabColorSwatches';
import { SurfacesSpecimen } from './componentsLabSurfaces';
import { OverlayOptionsSpecimen } from './componentsLabOverlayOptions';
import { SidebarPartsSpecimen } from './componentsLabSidebar';
import { ChatLookSpecimen, PlanChipSpecimen } from './componentsLabChatLook';
import {
  CustomizePartsSpecimen,
  CustomizeTileBenchmarkSpecimen,
} from './componentsLabCustomize';
import { CuratedWorkflowsSpecimen } from './componentsLabCurated';
import { WorkflowDesignerSpecimen } from './componentsLabWorkflowDesigner';
import { CreditsNoticesSpecimen } from './componentsLabCredits';
import { BotProposalCardSpecimen } from './componentsLabBotProposalCard';
import { WorkCardSpecimen } from './componentsLabWorkCard';
import { BotCreatorMarkSpecimen } from './componentsLabBotCreatorMark';
import { BotShareVersionsSpecimen } from './componentsLabBotShareVersions';
import { BotEmptyStateSpecimen } from './componentsLabBotEmptyState';
import { BotSetupChatSpecimen } from './componentsLabBotSetupChat';
import { BotTargetSpecimen } from './componentsLabBotTarget';
import { BotTileAvatarsSpecimen } from './componentsLabBotTileAvatars';
import { OnboardingBotIdentitySpecimen } from './componentsLabOnboardingBotIdentity';
import { CustomizeSidebarSpecimen } from './componentsLabCustomizeSidebar';
import { WorktreeRowTrailingSpecimen } from './componentsLabWorktreeRowTrailing';
import { BotHeldTaskSpecimen } from './componentsLabBotHeldTask';
import { BotDecisionLineSpecimen } from './componentsLabBotDecisionLine';
import { DecisionPromptSpecimen } from './componentsLabDecisionPrompt';
import { BotApprovalLineSpecimen } from './componentsLabBotApprovalLine';
import { BotWorkLineSpecimen } from './componentsLabBotWorkLine';
import { PipelineRunResumeSpecimen } from './componentsLabRunResume';
import {
  BotModeIntroSpecimen,
  BotModeNudgeSpecimen,
} from './componentsLabBotModeNudge';
import { BotModeStopsSpecimen } from './componentsLabBotModeStops';
import { BotTriggersSpecimen } from './componentsLabBotTriggers';
import {
  AccountSignInSpecimen,
  AuthProviderButtonSpecimen,
} from './componentsLabAccountSignIn';
import { BotSilentTurnNoteSpecimen } from './componentsLabBotSilentTurnNote';
import {
  BotContextProjectChipSpecimen,
  BotSilentRunFoldSpecimen,
} from './componentsLabBotComposerChat';
import { SyncedInventoryPausedSpecimen } from './componentsLabSyncedInventory';
import { ProviderRowsSpecimen } from './componentsLabProviderRows';
import { ProviderKeyRowSpecimen } from './componentsLabProviderKeyRow';
import { TurnNoticesSpecimen } from './componentsLabTurnNotices';
import { SettingsNextTurnSpecimen } from './componentsLabSettingsNextTurn';
import { CopyMcpServerSpecimen } from './componentsLabCopyMcpServer';
import { McpRemovalSpecimen } from './componentsLabMcpRemoval';
import {
  CloudReachBackPromptSpecimen,
  CloudReachBackSpecimen,
} from './componentsLabCloudReachBack';
import { W5RecoverySpecimen } from './componentsLabW5Recovery';
import { BackgroundServiceSpecimen } from './componentsLabBackgroundService';
import {
  ArchiveRecoveryListSpecimen,
  WorktreeRecoverySpecimen,
  ProjectDeletionRecoverySpecimen,
  ProjectRepositoriesDeletionSpecimen,
} from './componentsLabArchiveRecovery';
import {
  CloudCopyGitUncheckedSpecimen,
  CloudCopyInstalledSkillSpecimen,
  CloudCopyPluginSpecimen,
} from './componentsLabCloudCopy';
import {
  GoogleSubscriptionSpecimen,
  SettingsAndAgentsSpecimen,
} from './componentsLabSettings';
import { TablesSpecimen } from './componentsLabTables';
import { DetailHeaderSpecimen } from './componentsLabDetail';
import { CustomizeDetailPagesSpecimen } from './componentsLabCustomizeDetail';
import { CustomizeSourcesPrototypeSpecimen } from './componentsLabCustomizeSources';
import { FilesAndDiffsSpecimen } from './componentsLabFilesAndDiffs';
import { DrawerAndEntriesSpecimen } from './componentsLabDrawerAndEntries';
import { PendingSpecimen } from './componentsLabPending';
import { InstalledStatusSpecimen } from './componentsLabInstalledStatus';
import { ReferenceAndInstructionsSpecimen } from './componentsLabReferenceAndInstructions';
import { HomeAndResumeSpecimen } from './componentsLabHomeAndResume';
import { KeysAndMarkdownSpecimen } from './componentsLabKeysAndMarkdown';
import { ProvidersSpecimen } from './componentsLabProviders';
import { ProgressSpecimen } from './componentsLabProgress';
import { SegmentedControlSpecimen, TabBarSpecimen } from './componentsLabTabs';
import { SliderSpecimen } from './componentsLabSlider';
import { InlineCodeSpecimen } from './componentsLabInlineCode';
import {
  ButtonStage,
  ChipStage,
  ListRowStage,
  MarkersStage,
  SegmentedControlStage,
  TabBarStage,
} from './componentsLabStagesControls';
import {
  DialogStage,
  FactsStage,
  FailureStage,
  LoadingStage,
  NoticeStage,
  ReferenceChipsStage,
  ToastStage,
  TooltipStage,
} from './componentsLabStagesFeedback';

export const COMPONENTS_LAB_GROUPS = ['Unified', 'Not unified yet'] as const;
export type ComponentsLabGroup = (typeof COMPONENTS_LAB_GROUPS)[number];

export interface ComponentsLabEntry {
  readonly id: string;
  readonly name: string;
  readonly group: ComponentsLabGroup;
  readonly note: string;
  readonly source: string;
  readonly components?: readonly string[];
  readonly prs: readonly number[];
  readonly Stage?: () => JSX.Element;
  readonly View: () => JSX.Element;
}

export const COMPONENTS_LAB_ENTRIES: readonly ComponentsLabEntry[] = [
  ...FOUNDATION_LAB_ENTRIES,
  {
    id: 'button',
    name: 'Button',
    group: 'Unified',
    note: 'Every action is a capsule Button in one of five looks: primary, secondary, ghost, ghost-destructive and destructive. Links inside a sentence use variant="link". The stage shows hover, press, busy and done.',
    source: 'packages/ui-shared/src/primitives/Button.tsx',
    prs: [7044, 7062, 7066, 7067, 7068, 7070, 7071, 7076, 7198],
    Stage: ButtonStage,
    View: ButtonsSpecimen,
  },
  {
    id: 'list-row',
    name: 'List rows',
    group: 'Unified',
    note: 'One full-width row for every list, in three forms (press, link, static) and three sizes (28, 32, 40), with quiet trailing text and actions beside the press.',
    source: 'packages/ui-shared/src/primitives/ListRow.tsx',
    prs: [7076],
    Stage: ListRowStage,
    View: ListRowSpecimen,
  },
  {
    id: 'proxy-account-pin',
    name: 'Proxy account pin',
    group: 'Unified',
    note: "The usage popover pins one proxy account to a chat (CAN-10365): Automatic above the account cards, an icon-only ghost pin toggle with a tooltip on each card (the glyph fills while pinned; with the reason under it when the account can't be pinned), a notice on the pinned card when its account can't serve, and a line under the cards. A Claude chat can also choose its Claude login (CAN-10320), with the reason and fix when it can't, the proxy's label over its cards, an After this reply line, and which connectors the route allows.",
    source: 'packages/ui-shared/src/components/UsageAccountRouting.tsx',
    components: [
      'UsageAccountRoutingChoice',
      'UsageAccountNativeSignInChoice',
      'UsageAccountProxyGroupLabel',
      'UsageAccountConnectorNote',
      'UsageAccountRoutingStatus',
    ],
    prs: [],
    View: ProxyPinSpecimen,
  },
  {
    id: 'activity-card-items',
    name: 'Activity card items',
    group: 'Unified',
    note: 'The rows inside an Activity card section: status on the left, quiet facts at the right end, actions apart from them, with group labels, notes and a quiet Show more row. A row with a click gets the hover; one without stays plain text.',
    source: 'packages/ui-shared/src/components/ActivityCardItems.tsx',
    components: ['ActivityCardItem', 'ActivityCardGroup', 'ActivityCardNote'],
    prs: [12581],
    View: ActivityCardSpecimen,
  },
  {
    id: 'markers',
    name: 'Badge, count, dot and status glyph',
    group: 'Unified',
    note: 'Badge (regular and compact), Count, Dot (including connection dots) and StatusGlyph: every status and count uses these.',
    source: 'packages/ui-shared/src/primitives/{Badge,StatusGlyph}.tsx',
    prs: [7209],
    Stage: MarkersStage,
    View: MarkersSpecimen,
  },
  {
    id: 'chip',
    name: 'Chip',
    group: 'Unified',
    note: 'A removable or clickable token; every look is forced so hover and press show side by side.',
    source: 'packages/ui-shared/src/primitives/Chip.tsx',
    prs: [7209],
    Stage: ChipStage,
    View: ChipSection,
  },
  {
    id: 'markers-in-context',
    name: 'Markers in context',
    group: 'Unified',
    note: 'The markers placed in the rows and headers they ship in.',
    source:
      'apps/desktop-app/src/renderer/src/components/dev/componentsLabMarkers.tsx',
    prs: [7209],
    View: ContextSection,
  },
  {
    id: 'tab-bar',
    name: 'Tabs',
    group: 'Unified',
    note: 'One tab list for page, dialog and panel tabs: default or compact density, an optional count, a destructive tone and a vertical rail.',
    source: 'packages/ui-shared/src/primitives/TabBar.tsx',
    prs: [7213],
    Stage: TabBarStage,
    View: TabBarSpecimen,
  },
  {
    id: 'segmented-control',
    name: 'Segmented control',
    group: 'Unified',
    note: 'The one segmented picker for Settings and popovers: a capsule bg-depth track with a sliding capsule surface.',
    source: 'packages/ui-shared/src/primitives/SegmentedControl.tsx',
    prs: [],
    Stage: SegmentedControlStage,
    View: SegmentedControlSpecimen,
  },
  {
    id: 'slider',
    name: 'Slider',
    group: 'Unified',
    note: 'A stepped slider for a few ordered stops: drag or click to pick, arrow keys to step, Home and End for the ends. The composer effort panel uses it.',
    source: 'packages/ui-shared/src/primitives/Slider.tsx',
    prs: [],
    View: SliderSpecimen,
  },
  {
    id: 'inline-code',
    name: 'InlineCode',
    group: 'Unified',
    note: 'A branch name or path inside a sentence: secondary fill, compact padding and mono type at the size and line height of the text around it.',
    source: 'packages/ui-shared/src/primitives/InlineCode.tsx',
    prs: [],
    View: InlineCodeSpecimen,
  },
  ...FORMS_LAB_ENTRIES,
  {
    id: 'agent-alias-model',
    name: 'Agent alias model fields',
    group: 'Unified',
    note: "An Agent alias inherits its agent's model or chooses a concrete model, with separate Agent and Model errors and a clear action.",
    source: 'packages/ui-shared/src/components/AgentAliasModelFields.tsx',
    prs: [],
    View: AgentAliasModelSpecimen,
  },
  {
    id: 'model-selection-notice',
    name: 'Model selection notice',
    group: 'Unified',
    note: 'A desktop refusal and an unconfirmed model change remain distinct, with short, long and empty explanations.',
    source: 'packages/ui-shared/src/components/ModelSelectionNotice.tsx',
    prs: [],
    View: ModelSelectionSpecimen,
  },
  {
    id: 'model-replaced-notice',
    name: 'Model replaced notice',
    group: 'Unified',
    note: 'A saved model this computer replaces: checking and unavailable, an Ollama model with its start step, the automatic replacement, the composer and Remote Control wording, with and without dismiss.',
    source: 'packages/ui-shared/src/components/ModelReplacedNotice.tsx',
    prs: [11229],
    View: ModelReplacedSpecimen,
  },
  {
    id: 'settings-next-turn-notice',
    name: 'Settings next turn notice',
    group: 'Unified',
    note: "Above the composer while a reply runs after the chat's settings changed: a new message waits in the queue, and its Interrupt button sends it right away.",
    source: 'packages/ui-shared/src/components/SettingsNextTurnNotice.tsx',
    prs: [12502],
    View: SettingsNextTurnSpecimen,
  },
  {
    id: 'icon-scale',
    name: 'Icons',
    group: 'Unified',
    note: 'Six named steps on every AppIcons icon; an icon with no size is sm. Never a number, width/height or a size class.',
    source: 'packages/ui-shared/src/icons/icon-size.ts',
    prs: [7236],
    View: IconScaleSpecimen,
  },
  {
    id: 'reference-chips',
    name: 'Reference chips',
    group: 'Unified',
    note: 'ID-only references in chat: an accent chip when it opens something, grey for code and paths; sized in em so it follows the copy.',
    source: 'packages/ui-shared/src/primitives/InlineMention.tsx',
    prs: [7116],
    Stage: ReferenceChipsStage,
    View: ReferenceChipsSpecimen,
  },
  {
    id: 'notice',
    name: 'Notice',
    group: 'Unified',
    note: 'A state to know about while working: four intents that tint only the icon, trailing or below actions with the primary last, and the composer, settings and toast shapes.',
    source: 'packages/ui-shared/src/primitives/Notice.tsx',
    prs: [7218, 7225, 7226, 7227, 7228, 7229, 7234],
    Stage: NoticeStage,
    View: NoticeSpecimen,
  },
  {
    id: 'toast',
    name: 'Toasts',
    group: 'Unified',
    note: 'An outcome to see once: a Notice in the toast shape inside the shared ToastStack, three at most.',
    source: 'packages/ui-shared/src/components/ToastStack.tsx',
    prs: [7218],
    Stage: ToastStage,
    View: ToastSpecimen,
  },
  {
    id: 'failures',
    name: 'Errors and empty states',
    group: 'Unified',
    note: 'ErrorBanner for a failure inside a surface, ErrorState when the whole panel failed, EmptyState and EmptyStateRow when there is nothing yet.',
    source: 'packages/ui-shared/src/primitives/StatusBlocks.tsx',
    prs: [7218, 7225, 7226, 7227, 7228, 7229, 7234, 7081],
    Stage: FailureStage,
    View: FailureSpecimen,
  },
  {
    id: 'loading',
    name: 'Skeletons and spinners',
    group: 'Unified',
    note: 'Nothing for 200ms, then a skeleton in the content’s own layout, then one slow note after 8s; spinners only inside the busy control.',
    source:
      'packages/ui-shared/src/primitives/{Skeleton,Button,busy-layers,BusyLabel}.tsx, packages/ui-shared/src/components/DelayedLoadingPlaceholder.tsx',
    prs: [7081],
    Stage: LoadingStage,
    View: LoadingSpecimen,
  },
  {
    id: 'color-swatches',
    name: 'Color swatches',
    group: 'Unified',
    note: 'ColorSwatchPicker: one row of fixed palette swatches as a radio group, each named by the color it renders in, never a free-form color.',
    source: 'packages/ui-shared/src/components/ColorSwatchPicker.tsx',
    prs: [],
    View: ColorSwatchesSpecimen,
  },
  {
    id: 'progress',
    name: 'Progress',
    group: 'Unified',
    note: 'ProgressBar (6px) shows a label and value. ProgressRing comes in 16px and 24px sizes. ProgressSteps uses 12px status glyphs. All three use tones. SegmentsBar uses chart colors to show shares of a total.',
    source: 'packages/ui-shared/src/primitives/Progress.tsx',
    prs: [7358, 7364, 7365],
    View: ProgressSpecimen,
  },
  {
    id: 'charts',
    name: 'Charts',
    group: 'Unified',
    note: 'One chart kit for desktop and web: the range and granularity controls, four charts, and the tooltip and empty box every chart shares.',
    source:
      'packages/ui-app/src/charts/{charts,chart-controls}.tsx, packages/ui-shared/src/components/ChartParts.tsx',
    prs: [],
    View: ChartsSpecimen,
  },
  {
    id: 'facts',
    name: 'Fact lists',
    group: 'Unified',
    note: 'FactList for a panel’s facts and stat tiles, ValueRows for figures, Settings rows for a detail page’s facts.',
    source:
      'packages/ui-shared/src/primitives/FactList.tsx, packages/ui-shared/src/components/{settings/ValueRows,settings/SettingsRows}.tsx',
    prs: [7216, 7258],
    Stage: FactsStage,
    View: FactsSpecimen,
  },
  {
    id: 'dialogs',
    name: 'Dialogs',
    group: 'Unified',
    note: 'A small card over the app: a 16px title, content 24px from every side, actions at the bottom right. A confirmation asks one question before an action.',
    source: 'packages/ui-shared/src/primitives/{DialogModal,ConfirmDialog}.tsx',
    prs: [7215],
    Stage: DialogStage,
    View: DialogsSpecimen,
  },
  {
    id: 'customize-sources-prototype',
    name: 'Customize tabs (prototype)',
    group: 'Unified',
    note: 'Prototype with made-up entries: Customize as Installed, Recommended and Available, each one flat list with the item’s source on its second line. The tabs, search, filters, project switch, status menus and Log in work; nothing is saved.',
    source:
      'apps/desktop-app/src/renderer/src/components/dev/componentsLabCustomizeSources.tsx',
    prs: [],
    View: CustomizeSourcesPrototypeSpecimen,
  },
  {
    id: 'customize-parts',
    name: 'Customize page parts',
    group: 'Unified',
    note: 'The Customize breadcrumb trail, Installed availability, MCP health and inline action states, a row menu with its disabled and destructive items, and the new-harness catch-up offer in each state.',
    source:
      'packages/ui-shared/src/components/{CustomizeBreadcrumbs,CustomizeInstalledUnavailable,CustomizeRowMenu,HarnessCatchUpNotice,McpRowHealth}.tsx',
    prs: [],
    View: CustomizePartsSpecimen,
  },
  {
    id: 'customize-tile-benchmark',
    name: 'Customize tile benchmark',
    group: 'Unified',
    note: 'Every New Customize tile case on one layout: MCP connected, couldn’t connect, login needed and disabled; plugin; curated plugin; skill; skill inside a plugin; workflow; collection; ChatGPT app with and without a stand-in; update available; shared with me; and not installed. Also the curated plugin logos.',
    source:
      'packages/ui-shared/src/components/{CustomizeInstalledRow,CustomizeRowSplitButton,CustomizeWorksWithChips}.tsx',
    prs: [],
    View: CustomizeTileBenchmarkSpecimen,
  },
  {
    id: 'customize-detail-pages',
    name: 'Customize detail pages',
    group: 'Unified',
    note: 'New Customize’s one detail layout: logo, title and type, the tile’s publisher, actions on the title row, a three-line description, facts in the fixed order (Status, Health, Marketplace, Website, Other versions, Updated, Version, then the entity’s rows) with errors on their row, Works with and Contents. Also the plugin page before it is added.',
    source:
      'packages/ui-shared/src/components/CapabilityDetailLayout.tsx, packages/ui-app/src/capability/PluginCatalogDetail.tsx',
    prs: [],
    View: CustomizeDetailPagesSpecimen,
  },
  {
    id: 'curated-workflows',
    name: 'Curated workflows',
    group: 'Unified',
    note: 'The curated catalog failure and saved-copy notices, and the preview dialog a Browse row opens in each of its states.',
    source:
      'packages/ui-shared/src/components/{CuratedCatalogNotice,CuratedPipelinePreviewDialog}.tsx',
    prs: [],
    View: CuratedWorkflowsSpecimen,
  },
  {
    id: 'workflow-designer',
    name: 'Workflow designer',
    group: 'Unified',
    note: 'The Designer view of a workflow: numbered step cards with task names, Run at the same time groups, and read-only groups with Edit in YAML for shapes it cannot show, such as the jobs a router’s routes gate. Selection opens the host’s details panel.',
    source: 'packages/ui-app/src/workflows/designer/WorkflowDesigner.tsx',
    prs: [],
    View: WorkflowDesignerSpecimen,
  },
  {
    id: 'credits-notices',
    name: 'Credits recovery notice',
    group: 'Unified',
    note: 'The out-of-credits notice in its purchase and contact-an-admin arms, with one or several detail lines.',
    source: 'packages/ui-shared/src/components/CreditsRecoveryNotice.tsx',
    prs: [],
    View: CreditsNoticesSpecimen,
  },
  {
    id: 'bot-proposal-card',
    name: 'Bot proposal card',
    group: 'Unified',
    note: 'The in-chat card that asks whether to create or change a Bot, in every state of the answer and with no buttons when the host cannot answer.',
    source: 'packages/ui-shared/src/components/bots/BotProposalCard.tsx',
    prs: [11106],
    View: BotProposalCardSpecimen,
  },
  {
    id: 'bot-work-card',
    name: 'Bot work card',
    group: 'Unified',
    note: 'The inline card for a Task, chat, worktree or workflow run a Bot started, in every status, unread, without Open and with long text.',
    source: 'packages/ui-shared/src/components/bots/WorkCard.tsx',
    prs: [],
    View: WorkCardSpecimen,
  },
  {
    id: 'bot-decision-line',
    name: 'Bot Decided row',
    group: 'Unified',
    note: "The row for a decision a Bot made on its own: Override offered, overriding, overridden (undo and don't repeat), each problem line, no Override when the host cannot answer, and long text.",
    source: 'packages/ui-shared/src/components/bots/BotDecisionLine.tsx',
    prs: [13755],
    View: BotDecisionLineSpecimen,
  },
  {
    id: 'decision-chat-prompt',
    name: 'Decision above the message box',
    group: 'Unified',
    note: "A Bot's waiting decision in the chat it blocks: one question, several with a pager and a long title, hidden, narrow with an answer that was not sent, and the result rows (can undo, sent, changed first, withdrawn).",
    source: 'packages/ui-app/src/bots/decisions/DecisionPromptCard.tsx',
    prs: [],
    View: DecisionPromptSpecimen,
  },
  {
    id: 'bot-work-line',
    name: 'Bot work rows',
    group: 'Unified',
    note: 'The Tracking and Updated lines for a TrackWork call, with and without Open and with a long title; the check-in card offered, with Any time, saving and after a failed save; and the Suggestion label.',
    source: 'packages/ui-shared/src/components/bots/BotWorkLine.tsx',
    prs: [],
    View: BotWorkLineSpecimen,
  },
  {
    id: 'pipeline-run-resume',
    name: 'Resume a paused run',
    group: 'Unified',
    note: 'The Resume control of a run’s details, in the paused notice and among the run’s actions: ready, resuming, and while another action runs.',
    source:
      'packages/ui-app/src/code/activity/pipeline/PipelineRunResumeButton.tsx',
    prs: [15666],
    View: PipelineRunResumeSpecimen,
  },
  {
    id: 'bot-approval-line',
    name: 'Bot Waiting for you row',
    group: 'Unified',
    note: 'The row for a call a Bot mode held for the person: waiting with Approve, Always allow and Decline (busy while an answer is on its way), Always allow not offered, off under an org limit or refused, each mode note and answer problem, every answered and closed outcome, and the stored call in Details.',
    source: 'packages/ui-shared/src/components/bots/BotApprovalLine.tsx',
    prs: [],
    View: BotApprovalLineSpecimen,
  },
  {
    id: 'bot-mode-nudge',
    name: 'Bot mode streak card',
    group: 'Unified',
    note: 'After 5 of 5 approvals of one kind, offers Switch to Autopilot through the typed AUTOPILOT confirmation, Not now and Bot mode settings; saving, a failed save, and the "Mode changed to Autopilot by you." line after it.',
    source: 'packages/ui-app/src/bots/bot-mode/BotModeNudgeCard.tsx',
    prs: [],
    View: BotModeNudgeSpecimen,
  },
  {
    id: 'bot-mode-stops',
    name: 'Bot mode workflow stops',
    group: 'Unified',
    note: 'A run step a Bot mode stopped (needs approval, not allowed, Autopilot only, mode unreadable) with Review Bot mode and the gate text under Details, and the schedules a mode keeps from running alone, paused or on, with and without Review.',
    source: 'packages/ui-app/src/bots/bot-mode/BotModeBlockNotice.tsx',
    prs: [],
    View: BotModeStopsSpecimen,
  },
  {
    id: 'bot-mode-intro',
    name: 'Bot modes tip',
    group: 'Unified',
    note: 'The one-time Bot modes tip among a chat\'s messages: Settings, Not now and Switch to the friendly typed AUTOPILOT confirmation, and a × that ends it; saving and the "Mode changed to Autopilot by you." line after it. Also the Bot mode setting in a Bot\'s settings: normal, under an organization limit, a failed save and a failed load.',
    source: 'packages/ui-app/src/bots/bot-mode/BotModeIntroCard.tsx',
    prs: [],
    View: BotModeIntroSpecimen,
  },
  {
    id: 'bot-triggers',
    name: 'Bot triggers',
    group: 'Unified',
    note: "A custom Bot's Triggers tab: Linear, GitHub and Webhook tabs; a source not set up with its one button; one switch per event with copy chips; the ⋯ menu (Change label, Remove); the webhook's Available soon line; a failed save, loading and a failed load; the Telegram tab's setup steps (set up this computer, Connect Telegram, Send Telegram here, Turn on), its worked example, and two live samples that walk every step over an in-memory cloud.",
    source: 'packages/ui-app/src/bots/triggers/BotTriggersPanel.tsx',
    prs: [],
    View: BotTriggersSpecimen,
  },
  {
    id: 'auth-provider-button',
    name: 'Identity provider button',
    group: 'Unified',
    note: 'Google, GitHub and single sign-on buttons shared by the web login page, the invite lander and the desktop account screen, leading and centered, enabled and disabled.',
    source: 'packages/ui-shared/src/components/AuthProviderButton.tsx',
    prs: [],
    View: AuthProviderButtonSpecimen,
  },
  {
    id: 'account-sign-in',
    name: 'Account screen',
    group: 'Unified',
    note: 'The in-app account screen: every server method, email only with sign-up closed, single sign-on only, no method, and disabled; its steps (browser wait, sign-up, reset, second factor) open from the controls.',
    source: 'packages/ui-app/src/account-sign-in/AccountSignInPanel.tsx',
    prs: [],
    View: AccountSignInSpecimen,
  },
  {
    id: 'bot-tile-avatars',
    name: 'Bot tile avatars',
    group: 'Unified',
    note: 'Tile avatars drawn from a seed: a two-by-two mosaic of quarter circles, dots and blocks in one theme color on a tinted square, saved as an ordinary image avatar.',
    source: 'packages/ui-shared/src/components/bots/bot-tile-avatar.ts',
    prs: [],
    View: BotTileAvatarsSpecimen,
  },
  {
    id: 'bot-target',
    name: 'Bot target',
    group: 'Unified',
    note: 'The Orchestrator as a Home target: its row ahead of Chat without a project (default, active, selected), renamed with each avatar kind and a long name, and the trigger label while chosen.',
    source: 'packages/ui-shared/src/components/bots/BotTargetOption.tsx',
    prs: [],
    View: BotTargetSpecimen,
  },
  {
    id: 'bot-creator-mark',
    name: 'Bot creator mark',
    group: 'Unified',
    note: 'Creator mark: monitoring with Stop, not monitoring, unreadable, and no mark with Bots off.',
    source: 'packages/ui-shared/src/components/bots/BotCreatorMark.tsx',
    prs: [11314],
    View: BotCreatorMarkSpecimen,
  },
  {
    id: 'bot-share-versions',
    name: 'Bot share versions',
    group: 'Unified',
    note: "Share a Bot (CAN-10655): the version row (up to date, unpublished, publishing, published, refused, unknown), Publish update's review of what changed, the footer with Stop sharing as a quiet action, and a copy's update and share-gone notices.",
    source: 'packages/ui-app/src/sharing/SharePublicationCard.tsx',
    prs: [],
    View: BotShareVersionsSpecimen,
  },
  {
    id: 'bot-empty-state',
    name: 'Bot empty state',
    group: 'Unified',
    note: "An empty Bot chat shows the Bot's name, avatar and description or first message prompt. Desktop centers the current mode, when available, and a Customize button that opens the Bot's settings on one row below.",
    source: 'packages/ui-app/src/bots/BotEmptyState.tsx',
    prs: [],
    View: BotEmptyStateSpecimen,
  },
  {
    id: 'bot-setup-chat',
    name: 'New Bot setup',
    group: 'Unified',
    note: 'The conversational New Bot (CAN-10617): numbered steps in the gutter that turn into checks, the first card (avatar with its picker, the onboarding identity fields, Continue), the named header with its pencil, and every template as a bubble.',
    source: 'packages/ui-app/src/bots/BotSetupChat.tsx',
    components: [
      'BotSetupStep',
      'BotSetupCard',
      'BotNamedHeader',
      'BotTemplateBubbles',
    ],
    prs: [],
    View: BotSetupChatSpecimen,
  },
  {
    id: 'customize-sidebar',
    name: 'Customize sidebar',
    group: 'Unified',
    note: 'Customize sidebar on desktop and web: nav rows across the More menu, and the sections reordered, shown or hidden (Projects moves but never hides).',
    source: 'packages/ui-app/src/code/shell/sidebar/CustomizeSidebarModal.tsx',
    prs: [],
    View: CustomizeSidebarSpecimen,
  },
  {
    id: 'worktree-row-trailing',
    name: 'Worktree row trailing cluster',
    group: 'Unified',
    note: 'The compact worktree row’s right end in every combination of title length, Bot badge, live status, pull request state, archive badge, pin and line changes, at narrow and wide sidebar widths.',
    source: 'packages/ui-shared/src/components/WorktreeRow.tsx',
    prs: [14533],
    View: WorktreeRowTrailingSpecimen,
  },
  {
    id: 'bot-held-task',
    name: 'Held Bot task',
    group: 'Unified',
    note: 'A Bot task waiting for a free slot: the line in its chat for 1, 2 and 3 tasks at once, its Change to Work at once, the row hourglass in the spinner box (hidden on hover), and its first message greyed as queued.',
    source: 'packages/ui-app/src/bots/BotHeldTaskNotice.tsx',
    prs: [],
    View: BotHeldTaskSpecimen,
  },
  {
    id: 'bot-silent-turn-note',
    name: 'Silent Bot turn note',
    group: 'Unified',
    note: 'The quiet line in place of a Bot reply that was only the silence token: No reply when a person started the turn, Handled quietly when background input did.',
    source: 'packages/ui-shared/src/components/chat/BotSilentTurnNote.tsx',
    prs: [11262],
    View: BotSilentTurnNoteSpecimen,
  },
  {
    id: 'bot-silent-run-fold',
    name: 'Silent Bot run fold',
    group: 'Unified',
    note: 'The one quiet line a run of silent background Bot turns folds into, with one turn and several, closed and open.',
    source: 'packages/ui-shared/src/components/chat/BotSilentRunFold.tsx',
    prs: [11312],
    View: BotSilentRunFoldSpecimen,
  },
  {
    id: 'bot-context-project-chip',
    name: 'Bot composer project chip',
    group: 'Unified',
    note: 'The removable chip in a Bot composer naming the project that goes with the next message, with a short name and a long one that truncates.',
    source: 'packages/ui-shared/src/components/chat/BotContextProjectChip.tsx',
    prs: [11312],
    View: BotContextProjectChipSpecimen,
  },
  {
    id: 'synced-inventory-paused-notice',
    name: 'Synced inventory paused notice',
    group: 'Unified',
    note: 'The web notice for synced lists from a computer that paused syncing, with a named computer, no name, and a long name that wraps.',
    source: 'packages/ui-shared/src/components/SyncedInventoryPausedNotice.tsx',
    prs: [10129],
    View: SyncedInventoryPausedSpecimen,
  },
  {
    id: 'provider-choice-rows',
    name: 'Provider choice rows',
    group: 'Unified',
    note: "The Switch provider dialog's rows in each recovery state, resolved through the shared decision, with the notice button each state yields.",
    source: 'packages/ui-app/src/providers/ProviderChoiceList.tsx',
    prs: [9519],
    View: ProviderRowsSpecimen,
  },
  {
    id: 'provider-key-row',
    name: 'Provider key row',
    group: 'Unified',
    note: "One provider's own API key on the web Model providers page: loading, no key, connected with and without a model count or key hint, and rejected. Connect opens the masked editor. Desktop doesn't mount it.",
    source: 'packages/ui-app/src/providers/ProviderKeyRow.tsx',
    prs: [10390],
    View: ProviderKeyRowSpecimen,
  },
  {
    id: 'cloud-turn-notices',
    name: 'Cloud chat turn notices',
    group: 'Unified',
    note: "A host's note under a turn: a desktop cloud chat turn that used a skill's last published copy. Rendered from fixtures; no desktop page shows it yet (CAN-6605).",
    source: 'packages/ui-app/src/code/TurnNotices.tsx',
    prs: [8672],
    View: TurnNoticesSpecimen,
  },
  {
    id: 'cloud-copy-mcp-server',
    name: 'Add an MCP server to the cloud account',
    group: 'Unified',
    note: "The MCP server page's Add to cloud beside Move to cloud, and its consent dialog: every saved secret is an unticked box naming it, never its value, and Add stays disabled until one is ticked. Rendered from fixtures.",
    source: 'packages/ui-app/src/capability/CopyMcpServerDialog.tsx',
    prs: [],
    View: CopyMcpServerSpecimen,
  },
  {
    id: 'mcp-removal-repair',
    name: 'Device MCP removal repair',
    group: 'Unified',
    note: 'Interactive device-only repair fixtures: discovery, validation, confirmation, busy, unavailable, errors, saved uninstall and every removal outcome. No live backend calls.',
    source: 'packages/ui-app/src/capability/McpRemovalRepair.tsx',
    prs: [],
    View: McpRemovalSpecimen,
  },
  {
    id: 'cloud-reach-back',
    name: 'Cloud chats on a desktop MCP server',
    group: 'Unified',
    note: "The MCP server page's Cloud chats row, shown only where the cloudReachBack capability is on: off, and on with the tools chosen and recent calls. Allow… opens the opt-in. Rendered from fixtures.",
    source: 'packages/ui-app/src/capability/CloudReachBackSection.tsx',
    prs: [],
    View: CloudReachBackSpecimen,
  },
  {
    id: 'cloud-reach-back-prompt',
    name: 'Cloud chat tool prompt',
    group: 'Unified',
    note: 'The prompt before a cloud chat runs a tool on this computer: the chat approval card with Allow once and Deny only. Rendered from a fixture.',
    source: 'packages/ui-app/src/capability/ReachBackApprovalDialog.tsx',
    prs: [],
    View: CloudReachBackPromptSpecimen,
  },
  {
    id: 'agent-sent',
    name: 'Agent-sent messages and lifetime limit',
    group: 'Unified',
    note: 'The title row above a message another agent sent, as a block or inline; a Bot sender with its glyph, name and tinted bubble while the Bots experiment is on; and the helper lifetime limit notice in each state.',
    source:
      'packages/ui-shared/src/components/{chat/AgentSentTitle,UserBubble,chat/MessageEditEntry,bots/BotIdentityDirectory,chat/subagents/panel/LifetimeLimitNoticeDisplay}.tsx',
    prs: [],
    View: AgentSentSpecimen,
  },
  {
    id: 'w5-recovery-notice',
    name: 'Workspace recovery notice',
    group: 'Unified',
    note: 'Workspace recovery in every lifecycle and refusal state, with host and target capability gates, live archive review alone or beside cold recovery, busy actions and bounded diagnostic entries.',
    source: 'packages/ui-shared/src/components/W5RecoveryNotice.tsx',
    prs: [7548],
    View: W5RecoverySpecimen,
  },
  {
    id: 'background-service-notice',
    name: 'Background service notice',
    group: 'Unified',
    note: 'The background service failure above the blocked-changes banner, as desktop and Portal render it: Try again idle, busy and failed, Restart app after a degraded startup handoff (busy and refused), endpoint repair on this or the paired computer, Portal with Copy diagnostics only, and long text.',
    source: 'packages/ui-shared/src/components/BackgroundServiceNotice.tsx',
    prs: [9872],
    View: BackgroundServiceSpecimen,
  },
  {
    id: 'archive-recovery-list',
    name: 'Archive recovery list',
    group: 'Unified',
    note: 'Fixture-only live archive list: empty, checking, error, row-less entries, long names, retained material, interrupted resolution and deletion confirmation.',
    source: 'packages/ui-app/src/worktree-discard/WorktreeRecoveryPanel.tsx',
    prs: [9361],
    View: ArchiveRecoveryListSpecimen,
  },
  {
    id: 'worktree-recovery-dialog',
    name: 'Worktree recovery dialog',
    group: 'Unified',
    note: 'Keep worktree, Release and Finish offers, busy actions and their individual confirmed, refused, interrupted and unconfirmed results. Callbacks only change fixtures.',
    source: 'packages/ui-app/src/worktree-discard/WorktreeRecoveryDialog.tsx',
    prs: [9361],
    View: WorktreeRecoverySpecimen,
  },
  {
    id: 'project-deletion-recovery',
    name: 'Discard pending recovery before project deletion',
    group: 'Unified',
    note: 'The explicit project-deletion confirmation for pending recovery: default, busy, error and long project name, with fixture-only callbacks.',
    source:
      'packages/ui-shared/src/components/ProjectDeletionDiscardDialog.tsx',
    prs: [9361],
    View: ProjectDeletionRecoverySpecimen,
  },
  {
    id: 'project-repositories-deletion',
    name: 'Delete a project with repositories in its folder',
    group: 'Unified',
    note: "The confirmation before a project's own folder is deleted with Git repositories in it: checking, one, two and many repositories, an unfinished check, deleting and a changed list. The person types the project's name first. Callbacks only close the fixture.",
    source:
      'packages/ui-shared/src/components/ProjectRepositoriesDeletionDialog.tsx',
    prs: [],
    View: ProjectRepositoriesDeletionSpecimen,
  },
  {
    id: 'cloud-copy-plugin',
    name: 'Add a skill or plugin to the cloud account',
    group: 'Unified',
    note: "The consent dialog before a desktop skill or plugin goes to the cloud account: the files that go, and the secret-looking, git-ignored and linked files that don't, each with its reason and never as a choice. Rendered from fixtures.",
    source: 'packages/ui-app/src/capability/CloudCopyConsentDialog.tsx',
    prs: [],
    View: CloudCopyPluginSpecimen,
  },
  {
    id: 'cloud-copy-git-unchecked',
    name: 'Cloud copy when Git could not check the folder',
    group: 'Unified',
    note: "The same consent dialog for a skill whose folder Git couldn't check: it says so, and the other files left out still show.",
    source: 'packages/ui-app/src/capability/CloudCopyConsentDialog.tsx',
    prs: [],
    View: CloudCopyGitUncheckedSpecimen,
  },
  {
    id: 'cloud-copy-installed-skill',
    name: 'Add an installed skill to the cloud account',
    group: 'Unified',
    note: "The same consent dialog for a skill installed from GitHub, a URL or a local folder (CAN-6943): its cloud copy is never kept up to date, so there's no choice to; any later change asks again.",
    source: 'packages/ui-app/src/capability/CloudCopyConsentDialog.tsx',
    prs: [],
    View: CloudCopyInstalledSkillSpecimen,
  },
  {
    id: 'headings',
    name: 'Headings',
    group: 'Unified',
    note: 'Every heading is a Heading with a role and an outline level; a tone gives a heading status ink.',
    source: 'packages/ui-shared/src/primitives/Heading.tsx',
    prs: [],
    View: HeadingsSpecimen,
  },
  {
    id: 'spacing',
    name: 'Spacing',
    group: 'Unified',
    note: 'Sibling spacing comes from eight named roles on Stack and Inline, never a raw gap or margin.',
    source: 'packages/ui-shared/src/primitives/Stack.tsx',
    prs: [7215],
    View: SpacingSpecimen,
  },
  {
    id: 'surfaces',
    name: 'Surfaces and dividers',
    group: 'Unified',
    note: 'Every box is a Surface named by what it is (outline, group, card, raised, inset), with padding roles and a selected state; a light boundary is a Divider. Raw elements stay plain layout.',
    source: 'packages/ui-shared/src/primitives/Surface.tsx',
    prs: [],
    View: SurfacesSpecimen,
  },
  {
    id: 'selection-pill',
    name: 'Selection pill',
    group: 'Unified',
    note: 'The actions on a text selection in the file editor and the terminal: compact buttons with tooltips, Copy that shows Copied, placed in a pane or over the window.',
    source: 'packages/ui-shared/src/components/SelectionActionPill.tsx',
    prs: [],
    View: OverlayOptionsSpecimen,
  },
  {
    id: 'detail-header',
    name: 'Detail header',
    group: 'Unified',
    note: 'A detail page header (title, description, meta, actions, one notice) and the ⋯ More menu that leads its actions.',
    source:
      'packages/ui-shared/src/components/{DetailHeader,DetailMoreMenu}.tsx',
    prs: [],
    View: DetailHeaderSpecimen,
  },
  {
    id: 'files-and-diffs',
    name: 'Diff counts and file rows',
    group: 'Unified',
    note: 'DiffLineCounts, GroupedDiffStats, the root-group tree row in both presentations and the working-directory picker option.',
    source:
      'packages/ui-shared/src/components/{DiffLineCounts,GroupedDiffStats,FileRootGroupRow,DirectoryPickerOptionRow}.tsx',
    prs: [],
    View: FilesAndDiffsSpecimen,
  },
  {
    id: 'drawer-and-entries',
    name: 'Drawer actions and entry metadata',
    group: 'Unified',
    note: 'The drawer footer action and watcher control, and the source label and surface icon on Customize entries.',
    source:
      'packages/ui-shared/src/components/{DrawerInspectorAction,DrawerWatcherControl,EntrySourceLabel,EntrySurfaceIcon}.tsx',
    prs: [],
    View: DrawerAndEntriesSpecimen,
  },
  {
    id: 'tooltip-copy',
    name: 'Tooltip and copy button',
    group: 'Unified',
    note: 'One tooltip (with an optional shortcut) and one copy control that confirms in place.',
    source: 'packages/ui-shared/src/primitives/{Tooltip,CopyButton}.tsx',
    prs: [7082],
    Stage: TooltipStage,
    View: TooltipSpecimen,
  },
  {
    id: 'installed-status',
    name: 'Installed item status',
    group: 'Unified',
    note: 'The Active / Available / Disabled picker and its icon, the card control, and the detail Status row with configurations and notices.',
    source:
      'packages/ui-shared/src/components/{InstalledItemStatusPicker,InstalledItemStatusRow}.tsx',
    prs: [],
    View: InstalledStatusSpecimen,
  },
  {
    id: 'reference-and-instructions',
    name: 'Reference cards, ready lines and instructions',
    group: 'Unified',
    note: 'ReferenceHoverCard with its footer facts, ReadyStatusLine, and the InstructionsEditor shared by desktop cowork projects and web workspaces.',
    source:
      'packages/ui-shared/src/components/{ReferenceHoverCard,ReadyStatusLine,InstructionsEditor}.tsx',
    prs: [],
    View: ReferenceAndInstructionsSpecimen,
  },
  {
    id: 'home-and-resume',
    name: 'Home sections, resume rows and guest gate',
    group: 'Unified',
    note: 'HomeSection (hide and restore), the interrupted-session row in its selection and queue layouts, and the guest model gate in each state.',
    source:
      'packages/ui-shared/src/components/{HomeSection,InterruptedSessionRow,GuestModelGateContent}.tsx',
    prs: [],
    View: HomeAndResumeSpecimen,
  },
  {
    id: 'key-caps',
    name: 'Key caps',
    group: 'Unified',
    note: 'A keyboard hint is one filled cap per key. On its own line a cap is a capsule; at the end of a field, a tooltip or an option row it nests, with the same inset on three sides and the control’s corner less that inset.',
    source:
      'packages/ui-shared/src/primitives/Kbd.tsx, packages/ui-shared/src/primitives/KbdChip.tsx, packages/ui-shared/src/components/PromptSuggestionKeyHint.tsx',
    prs: [],
    View: KeyCapsSpecimen,
  },
  {
    id: 'keys-and-markdown',
    name: 'Shortcut chip and transcript markdown',
    group: 'Unified',
    note: 'A Button’s KbdChip on each look, transcript links that navigate or stay inert, and the scrolling table frame.',
    source: 'packages/ui-shared/src/components/{KbdChip,markdown-render}.tsx',
    prs: [],
    View: KeysAndMarkdownSpecimen,
  },
  {
    id: 'providers',
    name: 'Context providers',
    group: 'Unified',
    note: 'The icon style, the server-seeded layout tier and the Mermaid export services, each with a live readout and the component that reads it.',
    source:
      'packages/ui-shared/src/components/{icon-style,LayoutTierProvider,markdown-mermaid-export-context}.tsx',
    prs: [],
    View: ProvidersSpecimen,
  },
  {
    id: 'data-table',
    name: 'Tables',
    group: 'Unified',
    note: 'Every data table is the framed card: a 32px header band, 36px rows split by a hairline, numbers right-aligned; rows fill on hover only when they open something.',
    source: 'packages/ui-shared/src/primitives/DataTable.tsx',
    prs: [],
    View: TablesSpecimen,
  },
  {
    id: 'avatars',
    name: 'Avatars',
    group: 'Unified',
    note: 'DisplayAvatar: a circle for people and a rounded square for groups, grey initials or a photo with a hairline edge, an actor glyph in the same shell; five steps from 16 to 40px. PresenceAvatar adds a presence dot cut into its corner; AvatarStack overlaps up to three, then +N.',
    source: 'packages/ui-shared/src/primitives/DisplayAvatar.tsx',
    prs: [7359, 7363, 7367],
    View: AvatarsSpecimen,
  },
  ...GAP_ROOT_3C_LAB_ENTRIES,
  ...GAP_ROOT_3A_LAB_ENTRIES,
  ...GAP_ROOT_3D_LAB_ENTRIES,
  ...BOT_HOVER_CARD_LAB_ENTRIES,
  ...ORCHESTRATOR_IDENTITY_LAB_ENTRIES,
  ...GAP_ROOT_3B_LAB_ENTRIES,
  ...REGROUPED_LAB_ENTRIES,
  ...CHAT_MARKERS_LAB_ENTRIES,
  ...CHAT_QUEUE_LAB_ENTRIES,
  ...POLISH_BATCH_LAB_ENTRIES,
  ...DATA_CHOICES_LAB_ENTRIES,
  ...MESSAGING_APPS_LAB_ENTRIES,
  ...CHAT_TURN_LAB_ENTRIES,
  ...AGENT_ACTIVITY_LAB_ENTRIES,
  ...CHAT_SUBAGENTS_LAB_ENTRIES,
  {
    id: 'google-subscription',
    name: 'Google subscription',
    group: 'Unified',
    note: 'Connection, refresh and error states for personal Google subscriptions.',
    source:
      'packages/ui-shared/src/components/settings/GoogleSubscriptionRow.tsx',
    prs: [8527],
    View: GoogleSubscriptionSpecimen,
  },
  {
    id: 'settings-diff-agents',
    name: 'Settings pages, diff source and agent access',
    group: 'Unified',
    note: 'SettingsBackButton, SettingsButtonRow (open, open with an action, and select), LabsBadge, SettingsSaveBar, DiffSourceSelector and AgentAccessEditor, each in every state it has.',
    source:
      'packages/ui-shared/src/components/{settings/SettingsBackButton,settings/SettingsButtonRow,LabsBadge,settings/SettingsSaveBar,diff/DiffSourceSelector,external-agents/AgentAccessEditor}.tsx',
    prs: [],
    View: SettingsAndAgentsSpecimen,
  },
  {
    id: 'disclosures',
    name: 'Disclosures',
    group: 'Unified',
    note: 'Disclosure, and the parts for a body that lives apart from its toggle: sidebar section headers and list rows, tree toggles, the Usage rows and the settings list button, each in every state.',
    source:
      'packages/ui-shared/src/primitives/Disclosure.tsx, packages/ui-shared/src/components/SidebarMoreRow.tsx',
    prs: [],
    View: DisclosuresSpecimen,
  },
  {
    id: 'sidebar-parts',
    name: 'Sidebar parts',
    group: 'Unified',
    note: 'The sidebar nav marker, style picker, batch-removal notice, cleanup-failure notice and dialog, and the settings save line, each in every state.',
    source:
      'packages/ui-shared/src/components/{SidebarNavMarker,SidebarStylePicker,SidebarBatchRemovalNotice,SidebarBatchRemovalDialog,SettingsSaveStatus}.tsx',
    prs: [],
    View: SidebarPartsSpecimen,
  },
  {
    id: 'chat-look',
    name: 'Look, detail and tense providers',
    group: 'Unified',
    note: 'The chat detail, app name and step tense providers with the transcript parts that read them, and a live readout of each hook.',
    source: 'packages/ui-shared/src/components/chat-look.tsx',
    prs: [],
    View: ChatLookSpecimen,
  },
  {
    id: 'composer-actions',
    name: 'Composer actions',
    group: 'Unified',
    note: 'The trailing composer action sends, stops, or runs a terminal command. The terminal label shows the run location or the last error.',
    source:
      'packages/ui-shared/src/components/{ComposerSendButton,TerminalComposerMode}.tsx',
    prs: [],
    View: ComposerActionsSpecimen,
  },
  {
    id: 'composer-plan-chip',
    name: 'Composer plan chip',
    group: 'Unified',
    note: 'The Plan chip beside + (dismissible and toggle), the Workflow chip and the Question chip, in a composer-sized box: on, off, read only, compact, disabled and long label.',
    source:
      'packages/ui-shared/src/components/{composer-plan-chip,composer-workflow-chip}.tsx',
    prs: [],
    View: PlanChipSpecimen,
  },
  {
    id: 'onboarding',
    name: 'First-run onboarding',
    group: 'Unified',
    note: 'The split-step onboarding parts: agent rows in each connection state (an AI gateway’s setup form needs a live client, so a stand-in marks where it opens), the project list from searching to failed, step dots, the Git step, role bubbles and the welcome picture.',
    source: 'packages/ui-shared/src/components/onboarding/index.ts',
    components: [
      'OnboardingAgentRow',
      'OnboardingProjectList',
      'StepDots',
      'OnboardingGitGate',
      'RoleBubbles',
      'OnboardingWelcomeScene',
    ],
    prs: [],
    View: OnboardingSpecimen,
  },
  {
    id: 'onboarding-bot-identity',
    name: 'Bot name and avatar fields',
    group: 'Unified',
    note: 'A Bot’s name and avatar in the New Bot setup: the name field with suggestions (the host draws them at random), tile avatars in a circle with Shuffle, and Describe one when a generator is passed. As it opens, cleared, picked, taken name, failed save, saving, a long name and no generator.',
    source:
      'packages/ui-shared/src/components/onboarding/OnboardingBotIdentity.tsx',
    components: ['OnboardingBotIdentity'],
    prs: [],
    View: OnboardingBotIdentitySpecimen,
  },
  {
    id: 'not-unified',
    name: 'Waiting to be unified',
    group: 'Not unified yet',
    note: 'UI that still has more than one hand-made copy, with where the copies live and the shared component each one becomes.',
    source:
      'apps/desktop-app/src/renderer/src/components/dev/componentsLabPendingData.ts',
    prs: [],
    View: PendingSpecimen,
  },
];
