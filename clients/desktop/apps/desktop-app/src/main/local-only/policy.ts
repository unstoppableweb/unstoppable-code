import { isLocalOnlyBuild, isSelfHostBuild } from './profile';

export type LocalOnlyDisposition = 'off' | 'on-demand';

export type SelfHostDisposition = 'on' | LocalOnlyDisposition;

export type AutomaticCallId =
  | 'cloud.startup-outbox-flush'
  | 'cloud.blueprint-prefetch'
  | 'skills.audit'
  | 'skills.update-check'
  | 'marketplace.default-refresh'
  | 'marketplace.manifest-preview'
  | 'runtime.npm-download'
  | 'runtime.cursor-download'
  | 'helpers.unconnected-codex'
  | 'usage.anthropic-poll'
  | 'models.codex-account-refresh'
  | 'github.pr-poll'
  | 'avatars.project-cache'
  | 'telemetry.active-use-signal'
  | 'telemetry.anonymous-id'
  | 'telemetry.sync'
  | 'telemetry.usage-analytics-optout'
  | 'dictation.speech-model-update'
  | 'slack.thread-updates-wake'
  | 'automations.credits-hold-balance'
  | 'account-proxy.model-catalog';

export const AUTOMATIC_CALLS = {
  'automations.credits-hold-balance': 'off',
  'cloud.startup-outbox-flush': 'off',
  'cloud.blueprint-prefetch': 'off',
  'skills.audit': 'off',
  'skills.update-check': 'off',
  'marketplace.default-refresh': 'off',
  'marketplace.manifest-preview': 'off',
  'runtime.npm-download': 'off',
  'runtime.cursor-download': 'off',
  'helpers.unconnected-codex': 'off',
  'usage.anthropic-poll': 'on-demand',
  'models.codex-account-refresh': 'on-demand',
  'github.pr-poll': 'on-demand',
  'avatars.project-cache': 'off',
  'telemetry.active-use-signal': 'off',
  'telemetry.anonymous-id': 'off',
  'telemetry.sync': 'off',
  'telemetry.usage-analytics-optout': 'off',
  'dictation.speech-model-update': 'off',
  'slack.thread-updates-wake': 'off',
  'account-proxy.model-catalog': 'off',
} as const satisfies Record<AutomaticCallId, LocalOnlyDisposition>;

export const SELF_HOST_AUTOMATIC_CALLS = {
  'automations.credits-hold-balance': 'on',
  'cloud.startup-outbox-flush': 'on',
  'cloud.blueprint-prefetch': 'on',
  'skills.audit': AUTOMATIC_CALLS['skills.audit'],
  'skills.update-check': AUTOMATIC_CALLS['skills.update-check'],
  'marketplace.default-refresh': AUTOMATIC_CALLS['marketplace.default-refresh'],
  'marketplace.manifest-preview':
    AUTOMATIC_CALLS['marketplace.manifest-preview'],
  'runtime.npm-download': AUTOMATIC_CALLS['runtime.npm-download'],
  'runtime.cursor-download': AUTOMATIC_CALLS['runtime.cursor-download'],
  'helpers.unconnected-codex': AUTOMATIC_CALLS['helpers.unconnected-codex'],
  'usage.anthropic-poll': AUTOMATIC_CALLS['usage.anthropic-poll'],
  'models.codex-account-refresh':
    AUTOMATIC_CALLS['models.codex-account-refresh'],
  'github.pr-poll': AUTOMATIC_CALLS['github.pr-poll'],
  'avatars.project-cache': AUTOMATIC_CALLS['avatars.project-cache'],
  'telemetry.active-use-signal': AUTOMATIC_CALLS['telemetry.active-use-signal'],
  'telemetry.anonymous-id': AUTOMATIC_CALLS['telemetry.anonymous-id'],
  'telemetry.sync': AUTOMATIC_CALLS['telemetry.sync'],
  'telemetry.usage-analytics-optout':
    AUTOMATIC_CALLS['telemetry.usage-analytics-optout'],
  'dictation.speech-model-update':
    AUTOMATIC_CALLS['dictation.speech-model-update'],
  'slack.thread-updates-wake': 'on',
  'account-proxy.model-catalog': AUTOMATIC_CALLS['account-proxy.model-catalog'],
} as const satisfies Record<AutomaticCallId, SelfHostDisposition>;

function activeDisposition(id: AutomaticCallId): SelfHostDisposition {
  if (isLocalOnlyBuild()) return AUTOMATIC_CALLS[id];
  if (isSelfHostBuild()) return SELF_HOST_AUTOMATIC_CALLS[id];
  return 'on';
}

export function allowsAutomaticCall(id: AutomaticCallId): boolean {
  switch (activeDisposition(id)) {
    case 'on':
      return true;
    case 'off':
    case 'on-demand':
      return false;
  }
}

export function runsDeferredStartupTasksImmediately(): boolean {
  return (
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    ((process.env.CANOPY_E2E_LOCAL_ONLY === '1' && isLocalOnlyBuild()) ||
      (process.env.CANOPY_E2E_SELF_HOST === '1' && isSelfHostBuild()))
  );
}
