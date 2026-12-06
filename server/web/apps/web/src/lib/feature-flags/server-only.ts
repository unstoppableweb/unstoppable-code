/**
 * Server-only LaunchDarkly flags belong here.
 * This file must never be imported by packages/*, apps/desktop-app,
 * or apps/desktop-cli. Shared/client-visible flags belong in
 * @canopy/protocol/feature-flags.
 *
 * The registry mirrors the CLIENT_FEATURE_FLAGS shape so the server
 * evaluator can distinguish the two LaunchDarkly default modes:
 *
 * - `launchDarklyDisabledDefaultValue` applies when LaunchDarkly is not
 *   configured for the current runtime.
 * - `launchDarklyEnabledUnavailableValue` applies when LaunchDarkly is
 *   configured but cannot return data for a request. Web server evaluation
 *   never caches live values; each communication failure uses this fallback.
 */
export const SERVER_ONLY_FEATURE_FLAGS = {
  cloudMemoryUseEnabled: {
    key: 'canopy-cloud-memory-use-enabled',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Qualifies owner-only cloud memory policy and consent; delivery is separate.',
  },
  modelLibraryRequiresPurchase: {
    key: 'canopy-web-model-library-requires-purchase',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description: 'Require a settled card purchase for advanced model access.',
  },
  inviteLinksEnabled: {
    key: 'canopy-invite-links-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether single-use invite links can be created, viewed, and redeemed on the web app.',
  },
  windowsDownloadEnabled: {
    key: 'canopy-windows-download-enabled',
    // Windows installers are released. Local and unconfigured runtimes offer
    // them too; configured environments retain the live rollout/kill switch
    // and keep the existing fail-closed fallback during LaunchDarkly outages.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether the Windows (x64) desktop installer is offered on the Canopy Portal download page.',
  },
  emailPasswordAuthEnabled: {
    key: 'canopy-web-email-password-auth',
    // On when LaunchDarkly is not configured (local dev, self-hosted); a
    // configured deployment whose LaunchDarkly is unreachable stays off.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether email/password authentication is visible and usable on the web app.',
  },
  autoActivateSignupsEnabled: {
    key: 'canopy-web-auto-activate-signups',
    // Fail open when LaunchDarkly is not configured (local dev / self-hosted
    // runtimes with no SDK key): auto-activate signups so contributors can sign
    // in and reach the dashboard/download without an approval queue. Staging and
    // prod DO configure LaunchDarkly, so the enabled-unavailable fallback stays
    // closed and the flag only opens there when LaunchDarkly serves `true`.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'When enabled, new signups are created ACTIVE and existing PENDING accounts are activated on their next authenticated request, bypassing the invite gate.',
  },
  organizationMemoryEnabled: {
    key: 'canopy-web-organization-memory-enabled',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls organization-scoped memory ingestion, retrieval, and administration using an organization LaunchDarkly context.',
  },
  organizationTranscriptBrowserEnabled: {
    key: 'canopy-web-organization-transcript-browser-enabled',
    // Release and kill switch only (no plan gate): closed without LaunchDarkly
    // and closed on an outage, so a disabled feature is never revealed.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Lets organization owners browse, download and export the chat transcripts members share with the organization, using an organization LaunchDarkly context.',
  },
  notificationCampaignConfigEnabled: {
    key: 'canopy-notification-campaign-config-enabled',
    // Same shape as the curated catalog gate: fail open without LaunchDarkly
    // so local dev and self-hosted work with no SDK key, and fail closed on a
    // LaunchDarkly outage so an incident cannot accidentally launch served
    // campaigns. Safe either way -- desktop independently gates the whole
    // journey on `canopy-activation-journey-enabled`, so serving a document
    // to a client that will not act on it is inert. Admin authoring is
    // deliberately NOT gated, so the hub can stage content before launch.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether the public v1 notification campaign config endpoint serves hub-authored campaigns to desktop.',
  },
  curatedPluginCatalogEnabled: {
    key: 'canopy-curated-plugin-catalog-enabled',
    // Fail open without LaunchDarkly (local dev / self-hosted) so the catalog
    // works with no SDK key. Staging and prod configure LaunchDarkly, so the
    // catalog only launches there when LaunchDarkly serves `true`, and an
    // outage falls back to a hidden (empty) catalog rather than an accidental
    // launch. Admin authoring routes are deliberately NOT gated — the internal
    // hub populates content while this flag is off.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether the v1 curated plugin catalog endpoints serve content to desktop clients. Off = an empty catalog, which the desktop treats as "no curated plugins" end to end.',
  },
  browserGuestsEnabled: {
    key: 'canopy-web-browser-guests',
    // Off in BOTH modes. This is the only gate between an unauthenticated
    // visitor and a real `User` row, so an unconfigured runtime (local dev,
    // self-hosted) and a LaunchDarkly outage must both refuse to mint rather
    // than open an anonymous write path by omission.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls browser guest sessions: the Better Auth anonymous login endpoint and the unauthenticated guest-entry state of /chat. Off = /chat redirects anonymous visitors to /login exactly as before.',
  },
  mobileGuestsEnabled: {
    key: 'canopy-web-mobile-guests',
    // Off in BOTH modes, for the same reason as `canopy-web-browser-guests`:
    // it is the only gate between an unauthenticated mobile app and a real
    // `User` row, so neither an unconfigured runtime nor a LaunchDarkly outage
    // may open an anonymous write path by omission.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls mobile guest sessions: POST /api/mobile/guest-session and the availability the mobile login screen reads before offering "Continue as guest". Off = 404 on the mint and no guest entry.',
  },
  homeComposerEnabled: {
    key: 'canopy-web-home-composer',
    // Off in both modes. Since CAN-4769 this is the whole gate for the
    // signed-out composers (it no longer pairs with `canopy-web-browser-guests`),
    // so an unconfigured deployed runtime keeps them hidden as that pairing did.
    // `isSignedOutComposerEnabledForAnonymous` opens them in ordinary local
    // development and in the browser harness.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls the signed-out composers: the /work marketing hero, the signed-out /chat entry, and the marketing chat link to it. A signed-out send saves the prompt and signs in; no guest is minted.',
  },
  ssoRedirectEnabled: {
    key: 'canopy-web-sso-redirect',
    // Keep the automatic SSO entry flow testable in local development without
    // requiring a LaunchDarkly SDK key. Deployed runtimes configure
    // LaunchDarkly, so an outage fails closed and leaves explicit sign-in
    // available instead of forcing an unevaluated redirect rollout.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls automatic SSO entry on the configured Canopy web hosts. Explicit SSO login remains available when disabled.',
  },
  backendApiAgentPrefixEnabled: {
    key: 'canopy-web-backend-api-agent-prefix',
    // Off in both modes: moving the browser to the gateway prefix is an
    // explicit per-environment rollout, never an outage or local default.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Advertises the configured gateway backend API prefix to the browser while gateway hosts are configured.',
  },
  cloudPluginMarketplacesEnabled: {
    key: 'canopy-cloud-plugin-marketplaces-enabled',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls cloud marketplace ingest APIs, catalog exposure, and marketplace-plugin bundle resolution.',
  },
  cloudConversationV2Adoption: {
    key: 'canopy-web-cloud-conversation-v2-adoption',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether eligible authenticated users may create cloud chats with conversation protocol v2 after Core readiness succeeds.',
  },
  cloudChatSharingEnabled: {
    key: 'canopy-web-cloud-chat-sharing',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether owners may create CLOUD_CHAT shared-container grants for v2 cloud chats.',
  },
  ledgerIngestEnabled: {
    key: 'canopy-ledger-ingest-enabled',
    // The Agent Ledger's ingest kill switch (LD09), mirroring the client
    // `canopy-ledger-enabled` defaults: on without LaunchDarkly, so local dev
    // and self-hosted runtimes mirror with no SDK key, and off during a
    // LaunchDarkly outage, so ingest cannot open by accident. Off answers 503
    // with a retry directive and acknowledges nothing; desktops keep their
    // outboxes. It never gates mirror reads.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether desktops may register Agent Ledger scopes and push entries to the web mirror. Off rejects both with a retryable 503; mirror reads continue.',
  },
  cloudAiGatewayEnabled: {
    key: 'canopy-web-cloud-ai-gateway',
    // Off in both modes: cloud chats must never route a member's own gateway
    // key until the rollout explicitly turns it on.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether members can save AI gateway keys for cloud chats and whether the server may use them.',
  },
  cloudProviderKeysEnabled: {
    key: 'canopy-web-cloud-provider-keys',
    // Off in both modes: a person's own Anthropic or OpenAI key must never be
    // saved or used for cloud chats until the rollout turns it on. Turning it
    // off deletes nothing; stored keys are treated as absent.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether people can save their own Anthropic or OpenAI API keys for cloud chats and whether the server may use them.',
  },
  ownKeyComputeAllowanceEnabled: {
    key: 'canopy-web-own-key-compute-allowance',
    // Off in both modes: sandbox compute for turns on a person's own key or
    // gateway is paid with credits unless the rollout turns this on.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether a 0-credit Personal account may use sandbox compute, up to a monthly cap, for cloud chats on its own provider key or AI gateway.',
  },
  cloudAgentActions: {
    key: 'canopy-cloud-agent-actions',
    // Open without LaunchDarkly so local development and the hermetic cloud
    // E2E stack exercise agent actions; a configured environment fails closed
    // during an outage so agents cannot spawn or message chats unevaluated.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether cloud chat agents may use the Canopy agent-actions tools (environment reads, chat create/send, watchers).',
  },
  mcpServer: {
    key: 'canopy-web-mcp-server',
    // Open without LaunchDarkly so local development reaches the MCP servers;
    // a configured environment fails closed during an outage.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls both hosted web MCP servers, the OAuth authorization server, and their consent, confirmation, External agents, and navigation surfaces.',
  },
  mcpRemoteControl: {
    key: 'canopy-web-mcp-remote-control',
    // Same defaults as `mcpServer`, which it only narrows.
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether the hosted web Tasks MCP server exposes its Remote control tools.',
  },
  cloudAgentTasks: {
    key: 'canopy-web-cloud-agent-tasks',
    // Off in both modes: the kill switch for cloud subagent and background
    // task cards. Off, the web never announces the `agent_tasks` capability,
    // so Core keeps task frames out of its conversation, events and stream.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether cloud chats request Agentic Core subagent and background task frames and show them as agent cards.',
  },
  udOAuthInternalRoutingEnabled: {
    key: 'canopy-web-ud-oauth-internal-routing',
    // Off in both modes: the public UD OAuth path is the proven default.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Routes server-side UD OAuth token, userinfo, refresh, and revoke calls through UD_OAUTH_INTERNAL_BASE_URL. Browser authorize redirects stay public.',
  },
  // Cloud memory sync (CAN-5179) and its project identity (CAN-5189), one
  // per-user rollout flag, off in both modes as the lead decided
  // (docs/planning/2026-10-27-cloud-memory-sync/README.md section 28), so
  // nothing syncs until LaunchDarkly turns it on.
  memorySyncEnabled: {
    key: 'canopy-memory-sync-enabled',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for cloud memory sync and project identity, per user: mints memory-sync-v1 and project-identity-v1 on /account, the memory sync and project identity routes answer 404 while it is off, Personal registrations merge duplicates, and the memory worker consolidates only the scopes of owners it is on for.',
  },
  // Cloud pipeline runs (CAN-6085, plan CP-22): off in both modes, so no
  // workflow runs in the cloud until LaunchDarkly turns it on for an owner.
  cloudPipelines: {
    key: 'canopy-cloud-pipelines',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for cloud pipeline runs, per owner: the web core serves its cloud pipeline run operations only while it is on.',
  },
  // Cloud managed delegation (CAN-6291, plan phase A0): off in both modes,
  // so no cloud chat reaches the delegation operations until LaunchDarkly
  // turns it on for a user. Core keeps its own gate underneath.
  cloudManagedDelegation: {
    key: 'canopy-cloud-managed-delegation',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for cloud managed delegation, per user: the web core reports its core.managedDelegation operations available only while it is on.',
  },
  // Cloud memory reads (CAN-6464): off in both modes. Sync, separate cloud-use
  // consent and qualified admission remain mandatory; a flag evaluation
  // failure withholds the tools. Writes have an independent gate.
  cloudAgentMemory: {
    key: 'canopy-cloud-agent-memory',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for the memory tools of cloud chat agents, per chat owner: SearchMemory and ReadMemory require this gate, memory sync, separate cloud-use consent and qualified admission. Saving has an independent default-off write gate.',
  },
  cloudAgentMemoryDelivery: {
    key: 'canopy-cloud-agent-memory-delivery',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Reserved cloud memory prompt and file delivery gate; requires qualified owner-only admission and synchronous withdrawal on disable.',
  },
  cloudAgentMemoryWrites: {
    key: 'canopy-cloud-agent-memory-writes',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Independent cloud session SaveMemory gate; requires memory sync, cloud-use consent and qualified owner-only admission.',
  },
  // Cloud agent Feed tools (CAN-6313): off in both modes, so no cloud chat
  // writes to its owner's cloud Ledger until LaunchDarkly turns it on for an
  // owner; an outage fails closed.
  cloudAgentFeed: {
    key: 'canopy-cloud-agent-feed',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for the Feed tools of cloud chat agents, per chat owner: AddFeedEntry, SearchFeedEntries and UpdateFeedEntry are offered on the agent-actions surface only while it is on.',
  },
  // Shared automation chat-form guard (CAN-6455): off in both modes, so the
  // server keeps accepting chat-form shares until LaunchDarkly turns it on,
  // once desktops share workflows; an outage leaves shares accepted.
  sharedAutomationsChatFormGuard: {
    key: 'canopy-web-shared-automations-chat-form-guard',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rejects new or changed shared and curated automations in the chat form when a desktop that shares workflows would share them as a workflow.',
  },
  // Cloud agent account settings actions (CAN-6315): off in both modes, so
  // no cloud chat reads its owner's settings until LaunchDarkly turns it on
  // for an owner; an outage fails closed.
  cloudAgentSettings: {
    key: 'canopy-cloud-agent-settings',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for the account settings actions of cloud chat agents, per chat owner: settings.open (a web settings link) and, with AI gateway settings on, the settings.ai_gateway.* actions are offered on the agent-actions surface only while it is on.',
  },
  // GitHub App code reviews: off in both modes, so packaged
  // reviews keep posting through the person's `gh` and the App never
  // approves until LaunchDarkly turns it on for the acting user.
  githubAppReviews: {
    key: 'canopy-github-app-reviews',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for packaged code reviews posted as the GitHub App, per acting user: gates every App review write and the code review approval settings.',
  },
  slackChannelTables: {
    key: 'canopy-web-slack-channel-tables',
    // CAN-9008: which table set the Slack bot reads and decides its guarded
    // writes on. Off (the old `slack_*` tables) in both modes, so an
    // unconfigured runtime and a LaunchDarkly outage keep Slack where it has
    // always been. Both sets are written either way, so flipping it back is
    // an instant rollback with nothing lost.
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Slack bot table switch (CAN-9008): on, Slack reads and decides on the shared channel_* tables; off, on its slack_* tables. Both are written either way.',
  },
} as const;

export type ServerOnlyFeatureFlagName = keyof typeof SERVER_ONLY_FEATURE_FLAGS;

export type ServerOnlyFeatureFlagKey =
  (typeof SERVER_ONLY_FEATURE_FLAGS)[ServerOnlyFeatureFlagName]['key'];

export type ServerOnlyFeatureFlagValues = {
  [SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.modelLibraryRequiresPurchase.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.inviteLinksEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.emailPasswordAuthEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.autoActivateSignupsEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.organizationMemoryEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.organizationTranscriptBrowserEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.curatedPluginCatalogEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.notificationCampaignConfigEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudConversationV2Adoption.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudChatSharingEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.ownKeyComputeAllowanceEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.mcpServer.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.mcpRemoteControl.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentTasks.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.udOAuthInternalRoutingEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.memorySyncEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudPipelines.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudManagedDelegation.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryDelivery.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentFeed.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentSettings.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.sharedAutomationsChatFormGuard.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.githubAppReviews.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.slackChannelTables.key]: boolean;
};

export const SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS: ServerOnlyFeatureFlagValues =
  {
    [SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.modelLibraryRequiresPurchase.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.inviteLinksEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.inviteLinksEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.emailPasswordAuthEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.emailPasswordAuthEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.autoActivateSignupsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.autoActivateSignupsEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.organizationMemoryEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.organizationMemoryEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.organizationTranscriptBrowserEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.organizationTranscriptBrowserEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.curatedPluginCatalogEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.curatedPluginCatalogEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.notificationCampaignConfigEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.notificationCampaignConfigEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudConversationV2Adoption.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudConversationV2Adoption
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudChatSharingEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudChatSharingEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.ownKeyComputeAllowanceEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.ownKeyComputeAllowanceEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.mcpServer.key]:
      SERVER_ONLY_FEATURE_FLAGS.mcpServer.launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.mcpRemoteControl.key]:
      SERVER_ONLY_FEATURE_FLAGS.mcpRemoteControl
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentTasks.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentTasks
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.udOAuthInternalRoutingEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.udOAuthInternalRoutingEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.memorySyncEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.memorySyncEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudPipelines.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudPipelines.launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudManagedDelegation.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudManagedDelegation
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryDelivery.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentFeed.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentFeed.launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentSettings.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentSettings
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.sharedAutomationsChatFormGuard.key]:
      SERVER_ONLY_FEATURE_FLAGS.sharedAutomationsChatFormGuard
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.githubAppReviews.key]:
      SERVER_ONLY_FEATURE_FLAGS.githubAppReviews
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.slackChannelTables.key]:
      SERVER_ONLY_FEATURE_FLAGS.slackChannelTables
        .launchDarklyDisabledDefaultValue,
  };

export const SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS: ServerOnlyFeatureFlagValues =
  {
    [SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.modelLibraryRequiresPurchase.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.inviteLinksEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.inviteLinksEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.emailPasswordAuthEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.emailPasswordAuthEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.autoActivateSignupsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.autoActivateSignupsEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.organizationMemoryEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.organizationMemoryEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.organizationTranscriptBrowserEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.organizationTranscriptBrowserEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.curatedPluginCatalogEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.curatedPluginCatalogEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.notificationCampaignConfigEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.notificationCampaignConfigEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudConversationV2Adoption.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudConversationV2Adoption
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudChatSharingEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudChatSharingEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.ownKeyComputeAllowanceEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.ownKeyComputeAllowanceEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.mcpServer.key]:
      SERVER_ONLY_FEATURE_FLAGS.mcpServer.launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.mcpRemoteControl.key]:
      SERVER_ONLY_FEATURE_FLAGS.mcpRemoteControl
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentTasks.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentTasks
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.udOAuthInternalRoutingEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.udOAuthInternalRoutingEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.memorySyncEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.memorySyncEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudPipelines.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudPipelines
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudManagedDelegation.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudManagedDelegation
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryDelivery.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentFeed.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentFeed
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentSettings.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentSettings
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.sharedAutomationsChatFormGuard.key]:
      SERVER_ONLY_FEATURE_FLAGS.sharedAutomationsChatFormGuard
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.githubAppReviews.key]:
      SERVER_ONLY_FEATURE_FLAGS.githubAppReviews
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.slackChannelTables.key]:
      SERVER_ONLY_FEATURE_FLAGS.slackChannelTables
        .launchDarklyEnabledUnavailableValue,
  };
