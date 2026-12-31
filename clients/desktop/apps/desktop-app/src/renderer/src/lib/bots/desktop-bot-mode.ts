/**
 * Bot modes UI on desktop (CAN-10158): reads what decides a Bot's mode and
 * shows it through `resolveBotMode`, the one resolver main also enforces
 * with (`apps/desktop-app/src/main/bots/bot-mode.ts`). Saves go through S1
 * (a Bot's own mode, the Orchestrator's included, through
 * `bots:settings:save`; the `defaultBotMode` preference); the organization's
 * values are read through the hosted settings client, the same
 * `organization.settings.config` read main makes.
 *
 * Every stored value is parsed at read time: a garbled one is "not set", and
 * an organization policy that can't be read is `UNKNOWN_ORG_BOT_MODE_POLICY`
 * with `known: false`, so the UI never blames the organization for a failed
 * read. Nothing is cached across launches. Reads are keyed by the Bot, the
 * workspace context and the account, and run again on focus, on a
 * preferences broadcast, on a Bots change broadcast and after any save in
 * this window; a late reply for
 * an older key or an older read is dropped.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  BOT_MODE_DEFAULT,
  orgBotModePolicyFromConfig,
  parseBotMode,
  resolveBotMode,
  UNKNOWN_ORG_BOT_MODE_POLICY,
  type BotMode,
  type OrgBotModePolicy,
} from '@canopy/protocol/bots/bot-mode';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { BotModeOrgValues, BotModeView } from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { registeredHostedSettingsClient } from '@/client/hosted-settings-client-registry';
import { holdsStoredPreferences } from '@/components/settings/stored-preference-reads';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { saveDesktopBotMode } from './desktop-bots-client';

/** Whether Bot modes are rolled out (`canopy-desktop-bot-modes`). */
export function useDesktopBotModesEnabled(): boolean {
  return useFeatureFlagsStore((store) =>
    store.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key),
  );
}

// Any save in this window reads every shown mode again.
let saveVersion = 0;
const saveListeners = new Set<() => void>();

/** Reads every mode shown in this window again, after a save elsewhere here. */
export function noteBotModeSaved(): void {
  saveVersion += 1;
  for (const listener of saveListeners) listener();
}

function subscribeSaves(listener: () => void): () => void {
  saveListeners.add(listener);
  return (): void => {
    saveListeners.delete(listener);
  };
}

function useSaveVersion(): number {
  return useSyncExternalStore(subscribeSaves, () => saveVersion);
}

type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false };

interface OrgPolicyRead {
  readonly policy: OrgBotModePolicy;
  readonly known: boolean;
}

interface BotModeInputs {
  /** Absent when no Bot was asked for (the settings page). */
  readonly override: Read<BotMode | null> | null;
  readonly personalDefault: Read<BotMode | undefined>;
  /** `null` in Personal. */
  readonly org: OrgPolicyRead | null;
}

async function settled<T>(read: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    reportClientAppError(error);
    return { ok: false };
  }
}

/**
 * The Bot's own mode. The Orchestrator has no settings file and keeps its
 * own in preferences (CAN-10427); every other Bot in its settings.
 */
async function readOverride(botId: string): Promise<BotMode | null> {
  if (botId === APP_ADVISOR_BOT_ID) {
    const preferences = await window.api.loadPreferences();
    // Stand-ins from a failed read are no answer.
    if (!holdsStoredPreferences(preferences))
      throw new Error('Preferences could not be read.');
    return parseBotMode(preferences.appAdvisorBotMode) ?? null;
  }
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const settings = await bots.loadSettings({ botId });
  return parseBotMode(settings.botMode) ?? null;
}

async function readPersonalDefault(): Promise<BotMode | undefined> {
  const preferences = await window.api.loadPreferences();
  // Stand-ins from a failed read are no answer.
  if (!holdsStoredPreferences(preferences))
    throw new Error('Preferences could not be read.');
  return parseBotMode(preferences.defaultBotMode);
}

async function readOrgPolicy(organizationId: string): Promise<OrgPolicyRead> {
  const client = registeredHostedSettingsClient();
  if (client === null)
    return { policy: UNKNOWN_ORG_BOT_MODE_POLICY, known: false };
  try {
    const config = await client.read('organization.settings.config', {
      organizationId,
    });
    return { policy: orgBotModePolicyFromConfig(config), known: true };
  } catch (error) {
    reportClientAppError(error);
    return { policy: UNKNOWN_ORG_BOT_MODE_POLICY, known: false };
  }
}

async function readInputs(
  botId: string | null,
  organizationId: string | null,
): Promise<BotModeInputs> {
  const [override, personalDefault, org] = await Promise.all([
    botId === null ? Promise.resolve(null) : settled(() => readOverride(botId)),
    settled(readPersonalDefault),
    organizationId === null
      ? Promise.resolve(null)
      : readOrgPolicy(organizationId),
  ]);
  return { override, personalDefault, org };
}

interface BotModeReads {
  readonly context: WorkspaceContext;
  readonly orgName: string | null;
  /** `null` until this key's first read returns. */
  readonly inputs: BotModeInputs | null;
  readonly retry: () => void;
}

function useBotModeReads(botId: string | null, enabled: boolean): BotModeReads {
  const hydrated = useWorkspaceContextStore((store) => store.hydrated);
  const accountEpoch = useWorkspaceContextStore((store) => store.accountEpoch);
  const context = useWorkspaceContextStore(
    useShallow((store) => store.state.context),
  );
  const organizationId =
    context.kind === 'organization' ? context.organizationId : null;
  const orgName = useWorkspaceContextStore((store) =>
    organizationId === null
      ? null
      : (store.state.organizations.find((org) => org.id === organizationId)
          ?.name ?? null),
  );
  const version = useSaveVersion();
  const [attempt, setAttempt] = useState(0);
  const [reads, setReads] = useState<{
    readonly key: string;
    readonly inputs: BotModeInputs;
  } | null>(null);
  const key = `${botId ?? ''}\n${organizationId ?? ''}\n${accountEpoch}`;

  useEffect(() => {
    // Before main's context arrives the window would resolve in Personal.
    if (!enabled || !hydrated) return undefined;
    let cancelled = false;
    let latest = 0;
    const load = (): void => {
      latest += 1;
      const mine = latest;
      void readInputs(botId, organizationId).then((inputs) => {
        if (!cancelled && mine === latest) setReads({ key, inputs });
      });
    };
    load();
    const stopPreferences = window.api.onPreferencesChanged(load);
    // A Bot's own mode saved in another window or the docked Bot view: main
    // tells every window when a Bot's settings change (CAN-10161).
    const stopBots = window.api.bots?.onChanged(load);
    // The organization's may change in another window.
    window.addEventListener('focus', load);
    return (): void => {
      cancelled = true;
      stopPreferences();
      stopBots?.();
      window.removeEventListener('focus', load);
    };
  }, [enabled, hydrated, key, botId, organizationId, version, attempt]);

  const retry = useCallback((): void => setAttempt((value) => value + 1), []);
  return {
    context,
    orgName,
    inputs: reads?.key === key ? reads.inputs : null,
    retry,
  };
}

/**
 * A saved choice shown until the next read arrives, so the picker doesn't
 * snap back between the reply and the read. Dropped on failure; the read
 * that follows the save replaces it either way.
 */
interface ShownChoice<T> {
  readonly basis: BotModeInputs | null;
  readonly value: T;
}

function useShownChoice<T>(
  inputs: BotModeInputs | null,
): readonly [ShownChoice<T> | null, (value: T) => void, () => void] {
  const [choice, setChoice] = useState<ShownChoice<T> | null>(null);
  const show = useCallback(
    (value: T): void => setChoice({ basis: inputs, value }),
    [inputs],
  );
  const drop = useCallback((): void => setChoice(null), []);
  return [
    choice !== null && choice.basis === inputs ? choice : null,
    show,
    drop,
  ];
}

function orgScopeName(orgName: string | null): string {
  return orgName ?? 'your organization';
}

export interface DesktopBotModeState {
  /** `null` while it is read, or when the Bot's settings couldn't be read. */
  readonly view: BotModeView | null;
  readonly loadFailed: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly retry: () => void;
  readonly save: (mode: BotMode | null) => void;
}

/** One Bot's mode for its chat-header badge and Bot mode dialog. */
export function useDesktopBotMode(
  botId: string,
  enabled: boolean,
): DesktopBotModeState {
  const { context, orgName, inputs, retry } = useBotModeReads(botId, enabled);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [shown, show, drop] = useShownChoice<BotMode | null>(inputs);

  const save = useCallback(
    (mode: BotMode | null): void => {
      setSaving(true);
      setSaveFailed(false);
      show(mode);
      saveDesktopBotMode(botId, mode)
        .then((saved) => {
          if (saved !== mode) {
            drop();
            setSaveFailed(true);
          }
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          drop();
          setSaveFailed(true);
        })
        .finally(() => {
          setSaving(false);
          // What is saved decides what shows, including after a lost reply.
          noteBotModeSaved();
        });
    },
    [botId, show, drop],
  );

  const override = inputs?.override ?? null;
  const loadFailed =
    inputs !== null &&
    ((override !== null && !override.ok) || !inputs.personalDefault.ok);
  let view: BotModeView | null = null;
  if (
    inputs !== null &&
    override !== null &&
    override.ok &&
    inputs.personalDefault.ok
  ) {
    const orgPolicy = inputs.org?.policy;
    const personalDefault = inputs.personalDefault.value;
    const resolverInput = { context, personalDefault, orgPolicy };
    const botMode = shown === null ? override.value : shown.value;
    view = {
      effective: resolveBotMode({ ...resolverInput, botMode }),
      override: botMode,
      max: inputs.org === null ? null : inputs.org.policy.maxMode,
      org:
        inputs.org === null
          ? null
          : { name: orgScopeName(orgName), known: inputs.org.known },
    };
  }
  return { view, loadFailed, saving, saveFailed, retry, save };
}

export interface DesktopBotModeDefaultsState {
  /** Your default; `null` while it is read or when it couldn't be. */
  readonly value: BotMode | null;
  readonly loadFailed: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly retry: () => void;
  readonly save: (mode: BotMode) => void;
  /** The organization you work in; `null` in Personal or while read. */
  readonly org: BotModeOrgValues | null;
}

/** Settings › Permissions › Bot modes: your default and the org's values. */
export function useDesktopBotModeDefaults(
  enabled: boolean,
): DesktopBotModeDefaultsState {
  const { orgName, inputs, retry } = useBotModeReads(null, enabled);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [shown, show, drop] = useShownChoice<BotMode>(inputs);

  const save = useCallback(
    (mode: BotMode): void => {
      setSaving(true);
      setSaveFailed(false);
      show(mode);
      window.api
        .savePreferences({ defaultBotMode: mode })
        .then((reply) => {
          // A reply holding stand-ins is no answer: the read decides.
          if (
            holdsStoredPreferences(reply) &&
            parseBotMode(reply.defaultBotMode) !== mode
          ) {
            drop();
            setSaveFailed(true);
          }
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          drop();
          setSaveFailed(true);
        })
        .finally(() => {
          setSaving(false);
          noteBotModeSaved();
        });
    },
    [show, drop],
  );

  const personal = inputs?.personalDefault;
  const stored =
    personal?.ok === true ? (personal.value ?? BOT_MODE_DEFAULT) : null;
  return {
    // Never set is the built-in default.
    value: stored === null ? null : (shown?.value ?? stored),
    loadFailed: personal?.ok === false,
    saving,
    saveFailed,
    retry,
    save,
    org:
      inputs?.org === null || inputs?.org === undefined
        ? null
        : {
            name: orgScopeName(orgName),
            known: inputs.org.known,
            defaultMode: inputs.org.policy.defaultMode,
            maxMode: inputs.org.policy.maxMode,
          },
  };
}

/**
 * CAN-10162 R5: the current mode of each of `botIds`, for a workflow's
 * preflight, read and resolved as {@link useDesktopBotMode} reads one. A
 * Bot whose mode isn't read yet, or couldn't be, is missing: the preflight
 * reads that as unknown, never as allowed.
 */
export function useDesktopBotModes(
  botIds: readonly string[],
  enabled: boolean,
): ReadonlyMap<string, BotMode> {
  const hydrated = useWorkspaceContextStore((store) => store.hydrated);
  const accountEpoch = useWorkspaceContextStore((store) => store.accountEpoch);
  const context = useWorkspaceContextStore(
    useShallow((store) => store.state.context),
  );
  const organizationId =
    context.kind === 'organization' ? context.organizationId : null;
  const version = useSaveVersion();
  const ids = [...new Set(botIds)].sort().join('\n');
  const key = `${ids}\n\n${organizationId ?? ''}\n${accountEpoch}`;
  const [reads, setReads] = useState<{
    readonly key: string;
    readonly modes: ReadonlyMap<string, BotMode>;
  } | null>(null);

  useEffect(() => {
    if (!enabled || !hydrated || ids.length === 0) return undefined;
    let cancelled = false;
    let latest = 0;
    const load = (): void => {
      latest += 1;
      const mine = latest;
      const wanted = ids.split('\n');
      void Promise.all([
        settled(readPersonalDefault),
        organizationId === null
          ? Promise.resolve(null)
          : readOrgPolicy(organizationId),
        Promise.all(
          wanted.map(async (botId) => ({
            botId,
            override: await settled(() => readOverride(botId)),
          })),
        ),
      ]).then(([personalDefault, org, overrides]) => {
        if (cancelled || mine !== latest) return;
        const modes = new Map<string, BotMode>();
        if (personalDefault.ok)
          for (const { botId, override } of overrides) {
            if (!override.ok) continue;
            modes.set(
              botId,
              resolveBotMode({
                context,
                botMode: override.value,
                personalDefault: personalDefault.value,
                orgPolicy: org?.policy,
              }).mode,
            );
          }
        setReads({ key, modes });
      });
    };
    load();
    const stopPreferences = window.api.onPreferencesChanged(load);
    const stopBots = window.api.bots?.onChanged(load);
    window.addEventListener('focus', load);
    return (): void => {
      cancelled = true;
      stopPreferences();
      stopBots?.();
      window.removeEventListener('focus', load);
    };
  }, [enabled, hydrated, key, ids, organizationId, context, version]);

  return reads?.key === key ? reads.modes : NO_MODES;
}

const NO_MODES: ReadonlyMap<string, BotMode> = new Map();
