import type { LabsExperimentAvailability } from '../experiments';

interface ClientFeatureFlagDefinition {
  readonly key: string;
  readonly launchDarklyDisabledDefaultValue: boolean | number | string;
  readonly launchDarklyEnabledUnavailableValue: boolean | number | string;
  readonly localOnlyDefaultValue: boolean | number | string;
  readonly ownership: FeatureFlagOwnership;
  readonly description: string;
}

export type FeatureFlagOwnership = 'core' | 'interface' | 'both';

export const CLIENT_FEATURE_FLAGS = {
  canopyDesktopSplitStepOnboarding: {
    key: 'canopy-desktop-split-step-onboarding',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: true,
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'The split-step first-run onboarding dialog and the macOS Git dialog.',
  },
  canopyDesktopLabsEarlyAccess: {
    key: 'canopy-desktop-labs-early-access',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'both',
    description: 'Availability of the account Early access experiment.',
  },
  canopyDesktopLabsLocalSandbox: {
    key: 'canopy-desktop-labs-local-sandbox',
    launchDarklyDisabledDefaultValue: 'hidden',
    launchDarklyEnabledUnavailableValue: 'hidden',
    localOnlyDefaultValue: 'hidden',
    ownership: 'core',
    description: 'Availability of the Local sandbox Labs experiment.',
  },
  canopyDesktopLabsSidebar: {
    key: 'canopy-desktop-labs-sidebar',
    launchDarklyDisabledDefaultValue: 'on',
    launchDarklyEnabledUnavailableValue: 'on',
    localOnlyDefaultValue: 'on',
    ownership: 'core',
    description: 'Availability of the Sidebar experiment.',
  },
  canopyDesktopLabsBots: {
    key: 'canopy-desktop-labs-bots',
    launchDarklyDisabledDefaultValue: 'on',
    launchDarklyEnabledUnavailableValue: 'hidden',
    localOnlyDefaultValue: 'hidden',
    ownership: 'core',
    description: 'Whether Bots are available (the only switch).',
  },
  canopyDesktopLabsStatisticsPage: {
    key: 'canopy-desktop-labs-statistics-page',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'core',
    description: 'Availability of the Statistics page Labs experiment.',
  },
  canopyDesktopLabsAuditTrailPage: {
    key: 'canopy-desktop-labs-audit-trail-page',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'core',
    description: 'Availability of the Audit Trail page Labs experiment.',
  },
  canopyDesktopLabsPromptStash: {
    key: 'canopy-desktop-labs-prompt-stash',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'core',
    description: 'Availability of the Prompt stash Labs experiment.',
  },
  canopyDesktopLabsCustomizeDiscovery: {
    key: 'canopy-desktop-labs-customize-discovery',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'both',
    description:
      'Retired New Customize Labs experiment (graduated); no longer read.',
  },
  canopyDesktopLabsSteerByDefault: {
    key: 'canopy-desktop-labs-steer-by-default',
    launchDarklyDisabledDefaultValue: 'offered',
    launchDarklyEnabledUnavailableValue: 'offered',
    localOnlyDefaultValue: 'offered',
    ownership: 'both',
    description:
      'Retired Steer by default Labs experiment (always on); no longer read.',
  },
  canopyPostHogCaptureEnabled: {
    key: 'canopy-desktop-posthog-capture-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Allows desktop PostHog capture only within the bundled instrumentation settings.',
  },
  canopyPostHogSessionReplaySampleRate: {
    key: 'canopy-desktop-posthog-session-replay-sample-rate',
    launchDarklyDisabledDefaultValue: 100,
    launchDarklyEnabledUnavailableValue: 0,
    localOnlyDefaultValue: 0,
    ownership: 'interface',
    description:
      'Caps desktop PostHog replay sampling at a percentage from 0 to 100; never enables replay by itself.',
  },
  canopyPostHogAutocaptureEnabled: {
    key: 'canopy-desktop-posthog-autocapture-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Allows desktop PostHog click autocapture, rage clicks, dead clicks, and heatmaps while capture is enabled; never enables capture by itself.',
  },
  canopyLedgerEnabled: {
    key: 'canopy-ledger-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'both',
    description:
      'Gates the Agent Ledger local store and core handlers, agent tools, Feed panel, and Feed page.',
  },
  canopyDigestsEnabled: {
    key: 'canopy-digests-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Controls periodic Work Digest generation, delivery, and settings surfaces.',
  },
  canopyCloudSignInRequired: {
    key: 'canopy-cloud-sign-in-required',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Requires a connected Canopy Cloud account before the desktop app shell is usable; shows a blocking sign-in splash when disconnected.',
  },
  canopyDesktopBillingSetupGate: {
    key: 'canopy-desktop-billing-setup-gate',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: true,
    localOnlyDefaultValue: true,
    ownership: 'interface',
    description:
      'Shows the billing setup gate (the provider list) in place of a new-chat composer while no source can run a model (billing setup gate, 2026-11-25). A kill switch: off restores the composer.',
  },
  canopyRemoteWebPreview: {
    key: 'canopy-remote-web-preview',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Lets paired desktop computers and phones open this computer's local web servers over Remote Control (CAN-7705, phones CAN-11031): this computer advertises web preview and dials loopback streams, and Settings → Remote access shows its switch (CAN-7712). Off by default until the controller's preview browser ships.",
  },
  canopyDesktopChatFormat4Promotion: {
    key: 'canopy-desktop-chat-format4-promotion',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      'Controls whether desktop promotes writable chat scopes to storage format 4. Turning it off stops new promotions and never demotes a promoted scope.',
  },
  canopyDesktopChatFormat4Sweep: {
    key: 'canopy-desktop-chat-format4-sweep',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      'Controls whether desktop sweeps chat scopes nobody opens to storage format 4 in the background. It needs canopy-desktop-chat-format4-promotion on too; turning it off stops the sweep before its next scope and never demotes a promoted scope.',
  },
  canopyDesktopAntigravityHarnessReleased: {
    key: 'canopy-desktop-antigravity-harness-released',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Releases Antigravity from Labs: drops the Labs badge on Settings, Providers.',
  },
  canopyDesktopIssueTrackerJira: {
    key: 'canopy-desktop-issue-tracker-jira',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Offers Jira as an issue tracker: Settings → Jira, the saved connections a local run may read, saving them to the hosted store for cloud runs, and the project and organization issue tracker settings.',
  },
  canopyDesktopClaudeTuiWorkers: {
    key: 'canopy-desktop-claude-tui-workers',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'both',
    description:
      'Controls whether desktop Claude Worker terminal-mode settings and execution paths are visible and usable.',
  },
  canopyDesktopClaudeTuiChats: {
    key: 'canopy-desktop-claude-tui-chats',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'both',
    description:
      'Controls whether desktop Claude Code chat terminal-mode settings and composer controls are visible and usable.',
  },
  canopyDesktopClaudeModAdmission: {
    key: 'canopy-desktop-claude-mod-admission',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'core',
    description:
      'Controls personal Claude Mod admission before desktop Claude launches.',
  },
  canopyDesktopClaudeModSurface: {
    key: 'canopy-desktop-claude-mod-surface',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'core',
    description:
      'Controls whether an admitted Claude Mod draws its toasts, status lines and log lines in desktop Claude chats.',
  },
  canopyDesktopChatVisuals: {
    key: 'canopy-desktop-chat-visuals',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'core',
    description:
      'Controls whether desktop chat visuals are offered to agents and whether new visual tool calls can execute.',
  },
  canopyBillingEnabled: {
    key: 'canopy-billing-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Gates all Canopy billing surfaces (Stripe payment collection, pricing tiers/trials, native AI credits, billing panels, public pricing page, admin billing API). Off by default; every billing surface checks this one flag server-side.',
  },
  canopyDesktopSuggestedPrompts: {
    key: 'canopy-desktop-suggested-prompts',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: true,
    localOnlyDefaultValue: true,
    ownership: 'interface',
    description:
      'Controls whether MCP-aware suggested prompts render on the desktop New Task and blank chat empty states.',
  },
  canopySharedAutoModelRouting: {
    key: 'canopy-shared-auto-model-routing',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Controls Jev-powered per-turn Auto model routing and its organization Statistics attribution.',
  },
  canopyDesktopCloudChats: {
    key: 'canopy-desktop-cloud-chats',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Temporary: cloud cowork chats in the desktop sidebar and chat view through the web core (CAN-4185); remove at CAN-4186 rollout.',
  },
  canopyDesktopCloudCopyInstalledSkills: {
    key: 'canopy-desktop-cloud-copy-installed-skills',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Temporary: a desktop cloud chat's picker offers skills installed from GitHub, a URL or a local folder for a private cloud copy (CAN-6943); main refuses them while off.",
  },
  canopyFreeAccessEnabled: {
    key: 'canopy-free-access-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'interface',
    description:
      'Deprecated: retained for shipped builds. Makes every app feature free for signed-in users in older clients; no current code reads it.',
  },
  canopyDesktopMemoryLearnFromChats: {
    key: 'canopy-desktop-memory-learn-from-chats',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description: 'Learn local memory from eligible completed chat turns.',
  },
  canopyDesktopSlackOrchestratorRequests: {
    key: 'canopy-desktop-slack-orchestrator-requests',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Offers Slack requests to the Orchestrator: shows Slack under Settings → Connections (Messaging apps) on web and desktop, where a person links it and, on desktop, turns on this computer's listening, resolves their Slack mentions to the linked computer, desktop main serves a Slack session's send only while it is on, and the web Slack events endpoint records and announces mentions only while it is on for their workspace.",
  },
  canopyDesktopWebhookOrchestratorRequests: {
    key: 'canopy-desktop-webhook-orchestrator-requests',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Offers the personal webhook to the Orchestrator (CAN-9006): shows Webhook under Settings → Connections → Messaging apps on web and desktop, lets a person create webhook tokens, and desktop main serves a webhook session's send only while it is on.",
  },
  canopyDesktopWebhookWorkflows: {
    key: 'canopy-desktop-webhook-workflows',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Offers workflow webhooks: shows Workflow webhooks under Settings → Connections → Webhooks and on a workflow's Trigger tab, lets a person enable a workflow binding and its tokens, accepts the public workflow run and status endpoints, and desktop main serves a workflow webhook session's binding calls only while it is on.",
  },
  canopySharedPhoneVoiceCalls: {
    key: 'canopy-shared-phone-voice-calls',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      'Phone voice calls: a paired phone talks with the voice agent on this computer (CAN-8781).',
  },
  canopyDesktopBotModes: {
    key: 'canopy-desktop-bot-modes',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Bot modes: each Bot's turn carries the instructions for its effective mode (read-only, asks first, decides small things or autopilot), with its enforcement, the Bot mode dialog, the mode in Bot settings and the default mode settings.",
  },
  canopyDesktopBotModesShell: {
    key: 'canopy-desktop-bot-modes-shell',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      "Bot modes shell enforcement: below Autopilot a Bot's shell commands and unknown tools are refused, and its file writes stay in its folder and the temp folder.",
  },
  canopyDesktopBotWork: {
    key: 'canopy-desktop-bot-work',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Bot work: each Bot keeps a record of its work in a Work panel, can check in on due work, and needs the host's grant for an unprompted suggestion.",
  },
  canopyDesktopBotDecisions: {
    key: 'canopy-desktop-bot-decisions',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: true,
    ownership: 'core',
    description:
      'Bot decisions: a Bot opens a decision for the person, and the answer starts a turn in its chat.',
  },
  canopyDesktopPhoneDecisions: {
    key: 'canopy-desktop-phone-decisions',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      "Decisions on the phone: the computer owner's paired phone lists, reads and answers Bot decisions over remote control.",
  },
  canopyDesktopBotTriggers: {
    key: 'canopy-desktop-bot-triggers',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      "Bot triggers: a Bot's Triggers tab in its settings, where Linear, GitHub and webhook events are set up to start it.",
  },
  canopyLiveShare: {
    key: 'canopy-live-share',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'core',
    description:
      'Live share: owners invite people by email to watch a worktree or Cowork entry on their computer, and the web server mints live-share relay tokens for those grants (CAN-10166).',
  },
  canopySharedLiveArtifacts: {
    key: 'canopy-shared-live-artifacts',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Live artifacts: sharing an app running on a local port with a team, an organization or anyone with the link, served through the artifact gateway (CAN-10935).',
  },
  canopySharedArtifactRename: {
    key: 'canopy-shared-artifact-rename',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    localOnlyDefaultValue: false,
    ownership: 'both',
    description:
      'Rename for a shared artifact, static or live, in the Artifacts page menu and the viewer menu (CAN-11170).',
  },
} as const satisfies Record<string, ClientFeatureFlagDefinition>;

export type ClientFeatureFlagName = keyof typeof CLIENT_FEATURE_FLAGS;

export type ClientFeatureFlagKey =
  (typeof CLIENT_FEATURE_FLAGS)[ClientFeatureFlagName]['key'];

type CoreOwnedFlag = Extract<
  (typeof CLIENT_FEATURE_FLAGS)[ClientFeatureFlagName],
  { ownership: 'core' | 'both' }
>;

export type CoreFeatureFlagKey = CoreOwnedFlag['key'];

export const CORE_FEATURE_FLAG_KEYS: ReadonlySet<CoreFeatureFlagKey> = new Set(
  Object.values(CLIENT_FEATURE_FLAGS)
    .filter((flag): flag is CoreOwnedFlag => flag.ownership !== 'interface')
    .map((flag) => flag.key),
);

export function isCoreFeatureFlagKey(key: string): key is CoreFeatureFlagKey {
  return Object.values(CLIENT_FEATURE_FLAGS).some(
    (flag) => flag.key === key && flag.ownership !== 'interface',
  );
}

export type ClientFeatureFlagValues = {
  [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
    .key]: LabsExperimentAvailability;
  [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]: number;
  [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.key]: boolean;
  [CLIENT_FEATURE_FLAGS.canopySharedArtifactRename.key]: boolean;
};

export type FeatureFlagDefaultMode =
  | 'launchdarkly_disabled'
  | 'launchdarkly_enabled_unavailable';

export const CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS: ClientFeatureFlagValues =
  {
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyDigestsEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]:
      CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]:
      CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyBillingEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]:
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]:
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModes
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotWork
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]:
      CLIENT_FEATURE_FLAGS.canopyLiveShare.launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.key]:
      CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts
        .launchDarklyDisabledDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedArtifactRename.key]:
      CLIENT_FEATURE_FLAGS.canopySharedArtifactRename
        .launchDarklyDisabledDefaultValue,
  };

export const CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS: ClientFeatureFlagValues =
  {
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyDigestsEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]:
      CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]:
      CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyBillingEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]:
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]:
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModes
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotWork
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]:
      CLIENT_FEATURE_FLAGS.canopyLiveShare.launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.key]:
      CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts
        .launchDarklyEnabledUnavailableValue,
    [CLIENT_FEATURE_FLAGS.canopySharedArtifactRename.key]:
      CLIENT_FEATURE_FLAGS.canopySharedArtifactRename
        .launchDarklyEnabledUnavailableValue,
  };

export const CLIENT_FEATURE_FLAG_LOCAL_ONLY_DEFAULTS: ClientFeatureFlagValues =
  {
    [CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogCaptureEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogSessionReplaySampleRate
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyPostHogAutocaptureEnabled
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key]:
      CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBillingSetupGate.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.key]:
      CLIENT_FEATURE_FLAGS.canopyRemoteWebPreview.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Promotion
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatFormat4Sweep.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyBillingEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSuggestedPrompts.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key]:
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.key]:
      CLIENT_FEATURE_FLAGS.canopyFreeAccessEnabled.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests
        .localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key]:
      CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key]:
      CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopyLiveShare.key]:
      CLIENT_FEATURE_FLAGS.canopyLiveShare.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.key]:
      CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.localOnlyDefaultValue,
    [CLIENT_FEATURE_FLAGS.canopySharedArtifactRename.key]:
      CLIENT_FEATURE_FLAGS.canopySharedArtifactRename.localOnlyDefaultValue,
  };

export function getLocalOnlyClientFeatureFlagDefaults(): ClientFeatureFlagValues {
  return { ...CLIENT_FEATURE_FLAG_LOCAL_ONLY_DEFAULTS };
}

export const CLIENT_FEATURE_FLAG_DEFAULTS =
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS;

export const LABS_EXPERIMENT_FLAG_KEYS: ReadonlySet<string> = new Set([
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsPromptStash.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key,
  CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key,
]);

export function isLabsExperimentFlagKey(key: string): boolean {
  return LABS_EXPERIMENT_FLAG_KEYS.has(key);
}

export function getClientFeatureFlagDefaults(
  mode: FeatureFlagDefaultMode,
): ClientFeatureFlagValues {
  return mode === 'launchdarkly_disabled'
    ? { ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS }
    : { ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS };
}

export function getClientFeatureFlagDefaultValue(
  key: ClientFeatureFlagKey,
  mode: FeatureFlagDefaultMode,
): ClientFeatureFlagValues[ClientFeatureFlagKey] {
  return getClientFeatureFlagDefaults(mode)[key];
}

export function isClientFeatureFlagConfirmedEnabled(
  snapshot: Pick<FeatureFlagSnapshot, 'status' | 'values'>,
  key: ClientFeatureFlagKey,
): boolean {
  return snapshot.status !== 'not_configured' && snapshot.values[key] === true;
}

function inferDefaultModeFromStatus(
  status: FeatureFlagSnapshotStatus,
): FeatureFlagDefaultMode {
  return status === 'not_configured'
    ? 'launchdarkly_disabled'
    : 'launchdarkly_enabled_unavailable';
}

export type FeatureFlagSnapshotStatus =
  | 'not_configured'
  | 'initializing'
  | 'ready'
  | 'error';

export interface FeatureFlagSnapshot {
  values: ClientFeatureFlagValues;
  status: FeatureFlagSnapshotStatus;
  initialized: boolean;
  updatedAt: string;
  error: string | null;
}

export function getDefaultFeatureFlagSnapshot(
  status: FeatureFlagSnapshotStatus = 'not_configured',
  error: string | null = null,
  mode: FeatureFlagDefaultMode = inferDefaultModeFromStatus(status),
): FeatureFlagSnapshot {
  return {
    values: getClientFeatureFlagDefaults(mode),
    status,
    initialized: false,
    updatedAt: new Date(0).toISOString(),
    error,
  };
}
