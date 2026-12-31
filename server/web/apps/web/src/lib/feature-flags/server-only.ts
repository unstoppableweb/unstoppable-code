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
  windowsDownloadEnabled: {
    key: 'canopy-windows-download-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether the Windows (x64) desktop installer is offered on the Canopy Portal download page.',
  },
  emailPasswordAuthEnabled: {
    key: 'canopy-web-email-password-auth',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether email/password authentication is visible and usable on the web app.',
  },
  autoActivateSignupsEnabled: {
    key: 'canopy-web-auto-activate-signups',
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
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Lets organization owners browse, download and export the chat transcripts members share with the organization, using an organization LaunchDarkly context.',
  },
  browserGuestsEnabled: {
    key: 'canopy-web-browser-guests',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls browser guest sessions: the Better Auth anonymous login endpoint and the unauthenticated guest-entry state of /chat. Off = /chat redirects anonymous visitors to /login exactly as before.',
  },
  mobileGuestsEnabled: {
    key: 'canopy-web-mobile-guests',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls mobile guest sessions: POST /api/mobile/guest-session and the availability the mobile login screen reads before offering "Continue as guest". Off = 404 on the mint and no guest entry.',
  },
  mobileArtifactsEnabled: {
    key: 'canopy-web-mobile-artifacts',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for artifacts in the mobile app, per signed-in user: chat visuals, the Artifacts screen and artifact links. The app reads it from GET /api/v1/mobile-artifacts/availability. Off = the other /api/v1/mobile-artifacts routes answer 404.',
  },
  homeComposerEnabled: {
    key: 'canopy-web-home-composer',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls the signed-out composers: the /work marketing hero, the signed-out /chat entry, and the marketing chat link to it. A signed-out send saves the prompt and signs in; no guest is minted.',
  },
  ssoRedirectEnabled: {
    key: 'canopy-web-sso-redirect',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls automatic SSO entry on the configured Canopy web hosts. Explicit SSO login remains available when disabled.',
  },
  backendApiAgentPrefixEnabled: {
    key: 'canopy-web-backend-api-agent-prefix',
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
  cloudChatSharingEnabled: {
    key: 'canopy-web-cloud-chat-sharing',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether owners may create CLOUD_CHAT shared-container grants for v2 cloud chats.',
  },
  ledgerIngestEnabled: {
    key: 'canopy-ledger-ingest-enabled',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether desktops may register Agent Ledger scopes and push entries to the web mirror. Off rejects both with a retryable 503; mirror reads continue.',
  },
  cloudAiGatewayEnabled: {
    key: 'canopy-web-cloud-ai-gateway',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether members can save AI gateway keys for cloud chats and whether the server may use them.',
  },
  cloudProviderKeysEnabled: {
    key: 'canopy-web-cloud-provider-keys',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether people can save their own Anthropic or OpenAI API keys for cloud chats and whether the server may use them.',
  },
  cloudAgentActions: {
    key: 'canopy-cloud-agent-actions',
    launchDarklyDisabledDefaultValue: true,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether cloud chat agents may use the Canopy agent-actions tools (environment reads, chat create/send, watchers).',
  },
  cloudAgentTasks: {
    key: 'canopy-web-cloud-agent-tasks',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Controls whether cloud chats request Agentic Core subagent and background task frames and show them as agent cards.',
  },
  udOAuthInternalRoutingEnabled: {
    key: 'canopy-web-ud-oauth-internal-routing',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Routes server-side UD OAuth token, userinfo, refresh, and revoke calls through UD_OAUTH_INTERNAL_BASE_URL. Browser authorize redirects stay public.',
  },
  memorySyncEnabled: {
    key: 'canopy-memory-sync-enabled',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for cloud memory sync and project identity, per user: mints memory-sync-v1 and project-identity-v1 on /account, the memory sync and project identity routes answer 404 while it is off, Personal registrations merge duplicates, and the memory worker consolidates only the scopes of owners it is on for.',
  },
  cloudPipelines: {
    key: 'canopy-cloud-pipelines',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for cloud pipeline runs, per owner: the web core serves its cloud pipeline run operations only while it is on.',
  },
  cloudManagedDelegation: {
    key: 'canopy-cloud-managed-delegation',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for cloud managed delegation, per user: the web core reports its core.managedDelegation operations available only while it is on.',
  },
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
  cloudAgentFeed: {
    key: 'canopy-cloud-agent-feed',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for the Feed tools of cloud chat agents, per chat owner: AddFeedEntry, SearchFeedEntries and UpdateFeedEntry are offered on the agent-actions surface only while it is on.',
  },
  sharedAutomationsChatFormGuard: {
    key: 'canopy-web-shared-automations-chat-form-guard',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rejects new or changed shared and curated automations in the chat form when a desktop that shares workflows would share them as a workflow.',
  },
  cloudAgentSettings: {
    key: 'canopy-cloud-agent-settings',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for the account settings actions of cloud chat agents, per chat owner: settings.open (a web settings link) and, with AI gateway settings on, the settings.ai_gateway.* actions are offered on the agent-actions surface only while it is on.',
  },
  githubAppReviews: {
    key: 'canopy-github-app-reviews',
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
    description:
      'Rollout gate for packaged code reviews posted as the GitHub App, per acting user: gates every App review write and the code review approval settings.',
  },
} as const;

export type ServerOnlyFeatureFlagName = keyof typeof SERVER_ONLY_FEATURE_FLAGS;

export type ServerOnlyFeatureFlagKey =
  (typeof SERVER_ONLY_FEATURE_FLAGS)[ServerOnlyFeatureFlagName]['key'];

export type ServerOnlyFeatureFlagValues = {
  [SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.modelLibraryRequiresPurchase.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.emailPasswordAuthEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.autoActivateSignupsEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.organizationMemoryEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.organizationTranscriptBrowserEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.mobileArtifactsEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudPluginMarketplacesEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudChatSharingEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled.key]: boolean;
  [SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions.key]: boolean;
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
};

export const SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS: ServerOnlyFeatureFlagValues =
  {
    [SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.modelLibraryRequiresPurchase.key]: false,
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
    [SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled
        .launchDarklyDisabledDefaultValue,
    [SERVER_ONLY_FEATURE_FLAGS.mobileArtifactsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.mobileArtifactsEnabled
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
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions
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
  };

export const SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS: ServerOnlyFeatureFlagValues =
  {
    [SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled.key]: false,
    [SERVER_ONLY_FEATURE_FLAGS.modelLibraryRequiresPurchase.key]: false,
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
    [SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled
        .launchDarklyEnabledUnavailableValue,
    [SERVER_ONLY_FEATURE_FLAGS.mobileArtifactsEnabled.key]:
      SERVER_ONLY_FEATURE_FLAGS.mobileArtifactsEnabled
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
    [SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions.key]:
      SERVER_ONLY_FEATURE_FLAGS.cloudAgentActions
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
  };
