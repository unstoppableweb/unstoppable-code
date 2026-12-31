import type { StoredDomainPreferences } from '@canopy/core-runtime/node/preferences';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { trackDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { markGlobalApprovalRulesChanged } from '../approvals/rule-revisions';
import { applyOneWindowChoice } from './one-window-switch';
import type { PreferenceNativeEffects } from './preference-native-effects';
import type { ObservedClaudeModForeignEffect } from './preferences-domain-port';
import { broadcastPreferencesChanged } from './preferences-broadcast';
import { publishCommittedPreferences } from './preferences-committed';
import { commitSuggestionsGate } from './suggestions-gate';
import {
  ownsHostUsageData,
  readHostAuthority,
  suggestionsGateOf,
} from './preference-host-authority';
import {
  getUsageDataPolicy,
  usageDataConsentStateOf,
} from './usage-data-policy';

type PreferenceCommitGate =
  | { readonly origin: 'own'; readonly patchKeys: ReadonlySet<string> }
  | { readonly origin: 'foreign'; readonly changedKeys: ReadonlySet<string> };

type DomainValues = Readonly<StoredDomainPreferences>;

export interface DomainPreferenceChange {
  readonly previous: DomainValues;
  readonly next: DomainValues;
}

export interface ForeignPreferenceCommit extends DomainPreferenceChange {
  readonly revision: number;
  readonly changedKeys: ReadonlySet<string>;
  readonly confirmsAuthority?: () => boolean;
  readonly latest?: () => DomainValues;
  readonly claudeModEffect?: ObservedClaudeModForeignEffect;
}

export type PreferenceHostEffectInput = {
  readonly next: Pick<
    PreferencesData,
    | 'keepSystemAwakeWhileAgentsActive'
    | 'closeToTray'
    | 'globalFocusShortcutEnabled'
    | 'globalFocusShortcut'
    | 'useAsSystemDefaultBrowser'
  >;
} & PreferenceCommitGate;

export type PreferenceCommitEffectInput = {
  readonly next: PreferencesData;
} & PreferenceCommitGate;

export type PreferenceCommitChange = PreferenceCommitEffectInput & {
  readonly previous: PreferencesData;
};

export type ForeignPreferenceCommitChange = Extract<
  PreferenceCommitChange,
  { readonly origin: 'foreign' }
> & {
  readonly claudeModEffect?: ObservedClaudeModForeignEffect;
};

export interface PreferenceCommitHost {
  readonly native: PreferenceNativeEffects;
  correctFocusShortcut(refused: string, restored: string): Promise<boolean>;
  applyCommitOrdered(commit: ForeignPreferenceCommitChange): void;
  applyCommitEffects(commit: ForeignPreferenceCommitChange): Promise<void>;
}

const NOTIFICATION_INPUT_KEYS = [
  'osNotifications',
  'activationQuietHours',
  'promotionalNotifications',
] as const;
const FOCUS_SHORTCUT_KEYS = [
  'globalFocusShortcutEnabled',
  'globalFocusShortcut',
] as const;

export function commitTouches(
  gate: PreferenceCommitGate,
  keys: readonly (keyof PreferencesData)[],
): boolean {
  const named = gate.origin === 'own' ? gate.patchKeys : gate.changedKeys;
  return keys.some((key) => named.has(key));
}

export function commitChanged<Key extends keyof PreferencesData>(
  commit: PreferenceCommitChange,
  key: Key,
  same: (
    previous: PreferencesData[Key],
    next: PreferencesData[Key],
  ) => boolean = (previous, next) => previous === next,
): boolean {
  if (commit.origin === 'foreign') return commit.changedKeys.has(key);
  return !same(commit.previous[key], commit.next[key]);
}

function reapplies(
  gate: PreferenceCommitGate,
  key: keyof PreferencesData,
): boolean {
  return gate.origin === 'own' || gate.changedKeys.has(key);
}

let registeredHost: PreferenceCommitHost | null = null;
let committedSequence = 0;
let lastAppliedRevision = Number.NEGATIVE_INFINITY;

export function registerPreferenceCommitHost(host: PreferenceCommitHost): void {
  registeredHost = host;
}

export function claimPreferenceRevision(revision: number): boolean {
  if (revision <= lastAppliedRevision) return false;
  lastAppliedRevision = revision;
  return true;
}

export function committedPreferencesSequence(): number {
  return committedSequence;
}

export async function settleDomainPreferenceCommit({
  previous,
  next,
}: DomainPreferenceChange): Promise<void> {
  if (
    previous.googleSubscriptionDisconnected !==
    next.googleSubscriptionDisconnected
  ) {
    const { retireAntigravityConnection } =
      await import('@canopy/core-runtime/node/agent/providers/antigravity');
    retireAntigravityConnection(next.googleSubscriptionDisconnected === true);
    const { invalidateAntigravityModels } =
      await import('../antigravity/models');
    invalidateAntigravityModels();
    const { broadcastModelRegistryUpdated } =
      await import('../models/model-registry');
    const { notifyModelCatalogChanged } =
      await import('../remote-projection/agent-catalog-compatibility');
    broadcastModelRegistryUpdated();
    trackDetachedWork(() => notifyModelCatalogChanged());
  }
  if (
    JSON.stringify(previous.disabledInstalledItems ?? []) !==
      JSON.stringify(next.disabledInstalledItems ?? []) ||
    JSON.stringify(previous.parkedCodexPlugins ?? []) !==
      JSON.stringify(next.parkedCodexPlugins ?? [])
  ) {
    const { notifyInstalledItemsChanged } =
      await import('../installed-items/installed-item-events');
    notifyInstalledItemsChanged();
  }
}

export function applyCommittedDomainPreferences(
  next: DomainValues,
  merged: Readonly<PreferencesData>,
  unconfirmed: boolean,
): void {
  committedSequence += 1;
  if (!ownsHostUsageData()) commitSuggestionsGate(next);
  publishCommittedPreferences(merged);
  applyOneWindowChoice(next.oneWindowEnabled, unconfirmed);
  applyCommittedUsageData(next);
}

export function applyCommittedUsageData(
  committed: Pick<
    PreferencesData,
    | 'usageData'
    | 'legalConsentAcceptedAt'
    | 'usageAnalyticsDeclinedAtOnboarding'
  >,
): void {
  if (ownsHostUsageData()) return;
  getUsageDataPolicy().setStored(
    committed.usageData,
    usageDataConsentStateOf(committed),
  );
}

export function applyHostAuthorityGates(): void {
  const authority = readHostAuthority();
  if (authority === null) return;
  applyOneWindowChoice(
    authority.served.oneWindowEnabled,
    authority.kind !== 'confirmed',
  );
  const gate = suggestionsGateOf(authority);
  if (gate !== null) commitSuggestionsGate(gate);
}

export function applyPreferencesRecoveryLatched(): void {
  markGlobalApprovalRulesChanged();
  applyOneWindowChoice(undefined, true);
  broadcastPreferencesChanged();
}

export function applyPreferencesRecovered(
  restored: DomainValues,
  unconfirmed: boolean,
): void {
  markGlobalApprovalRulesChanged();
  applyOneWindowChoice(restored.oneWindowEnabled, unconfirmed);
}

export function applyImmediateHostEffects(
  input: PreferenceHostEffectInput,
  native: PreferenceNativeEffects,
): void {
  if (reapplies(input, 'keepSystemAwakeWhileAgentsActive'))
    native.keepAwake.setEnabled(input.next.keepSystemAwakeWhileAgentsActive);
  if (reapplies(input, 'closeToTray'))
    native.backgroundPresence.applyCloseToTray(input.next.closeToTray);
  if (commitTouches(input, NOTIFICATION_INPUT_KEYS))
    native.activationSchedule.notificationInputsChanged();
}

async function syncFocusShortcut(
  next: PreferenceHostEffectInput['next'],
  host: PreferenceCommitHost,
): Promise<void> {
  const service = host.native.focusShortcut();
  if (service === null) return;
  const config = {
    enabled: next.globalFocusShortcutEnabled,
    accelerator: next.globalFocusShortcut,
  };
  if (service.apply(config).ok) return;
  const restored = service.getActiveAccelerator();
  if (restored === null || restored === config.accelerator) return;
  if (!(await host.correctFocusShortcut(config.accelerator, restored))) return;
  service.apply({ enabled: config.enabled, accelerator: restored });
}

export async function applySettledHostEffects(
  input: PreferenceHostEffectInput,
  host: PreferenceCommitHost,
  defaultBrowserRegistration?: Promise<unknown>,
): Promise<void> {
  if (commitTouches(input, FOCUS_SHORTCUT_KEYS)) {
    try {
      await syncFocusShortcut(input.next, host);
    } catch {}
  }
  if (commitTouches(input, ['useAsSystemDefaultBrowser'])) {
    try {
      await (defaultBrowserRegistration ??
        host.native.defaultBrowser.requestRegistration(
          input.next.useAsSystemDefaultBrowser === true,
        ));
    } catch {}
  }
}

export function applyForeignCommitOrdered(
  commit: ForeignPreferenceCommitChange,
): void {
  registeredHost?.applyCommitOrdered(commit);
}

function claudeModReloadEffectForForeignCommit(
  commit: ForeignPreferenceCommitChange,
): ObservedClaudeModForeignEffect | null {
  const admissionsChanged = commit.changedKeys.has('claudeModAdmissions');
  const disabledChanged = commit.changedKeys.has('claudeModsDisabled');
  if (!admissionsChanged && !disabledChanged) return null;

  const prevAdmissions = commit.previous.claudeModAdmissions ?? [];
  const nextAdmissions = commit.next.claudeModAdmissions ?? [];
  const nextByPlugin = new Map(
    nextAdmissions.map((entry) => [entry.pluginId, entry.contentDigest]),
  );
  const anyRemovedOrChanged = prevAdmissions.some(
    (entry) => nextByPlugin.get(entry.pluginId) !== entry.contentDigest,
  );
  const sessionModRemoved = prevAdmissions.some(
    (entry) =>
      entry.pluginId.endsWith('@claude-session') &&
      !nextByPlugin.has(entry.pluginId),
  );
  const killSwitchEnabled =
    disabledChanged && commit.next.claudeModsDisabled === true;

  return {
    reload: disabledChanged || anyRemovedOrChanged ? 'all' : 'skipped',
    bumpConsentEpoch: sessionModRemoved || killSwitchEnabled,
  };
}

export async function applyForeignHostEffects(
  commit: ForeignPreferenceCommitChange,
): Promise<void> {
  const modEffect =
    commit.claudeModEffect ?? claudeModReloadEffectForForeignCommit(commit);
  if (modEffect !== null) {
    if (
      modEffect.bumpConsentEpoch &&
      modEffect.consentEpochAlreadyBumped !== true
    ) {
      const { bumpClaudeModConsentEpoch } =
        await import('@canopy/desktop-shared/node/claude/claude-mod-consent-epoch');
      bumpClaudeModConsentEpoch();
    }
    const { reloadClaudeChatsForModChange } =
      await import('./claude-mod-admission-service');
    await reloadClaudeChatsForModChange(modEffect.reload);
  }
  await registeredHost?.applyCommitEffects(commit);
}
