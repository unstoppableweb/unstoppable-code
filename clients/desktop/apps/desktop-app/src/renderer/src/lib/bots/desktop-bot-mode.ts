import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  BOT_MODE_DEFAULT,
  orgBotModePolicyFromConfig,
  parseBotMode,
  parseStoredBotMode,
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

export function useDesktopBotModesEnabled(): boolean {
  return useFeatureFlagsStore((store) =>
    store.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key),
  );
}

let saveVersion = 0;
const saveListeners = new Set<() => void>();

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
  readonly override: Read<BotMode | null> | null;
  readonly personalDefault: Read<BotMode | undefined>;
  readonly org: OrgPolicyRead | null;
  readonly limitKnown: boolean;
}

async function settled<T>(read: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    reportClientAppError(error);
    return { ok: false };
  }
}

async function readOverride(botId: string): Promise<BotMode | null> {
  if (botId === APP_ADVISOR_BOT_ID) {
    const preferences = await window.api.loadPreferences();
    if (!holdsStoredPreferences(preferences))
      throw new Error('Preferences could not be read.');
    return parseStoredBotMode(preferences.appAdvisorBotMode) ?? null;
  }
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  const settings = await bots.loadSettings({ botId });
  return parseStoredBotMode(settings.botMode) ?? null;
}

async function readPersonalDefault(): Promise<BotMode | undefined> {
  const preferences = await window.api.loadPreferences();
  if (!holdsStoredPreferences(preferences))
    throw new Error('Preferences could not be read.');
  return parseStoredBotMode(preferences.defaultBotMode);
}

async function readLimitKnown(botId: string): Promise<boolean> {
  const read = await settled(async () => {
    const bots = window.api?.bots;
    if (!bots) throw new Error('Bot settings are not available here.');
    return (await bots.loadModeLimit({ botId })).known;
  });
  return read.ok && read.value;
}

async function readModeInForce(botId: string): Promise<BotMode> {
  const bots = window.api?.bots;
  if (!bots) throw new Error('Bot settings are not available here.');
  return (await bots.loadModeInForce({ botId })).mode;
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
  const [override, personalDefault, org, limitKnown] = await Promise.all([
    botId === null ? Promise.resolve(null) : settled(() => readOverride(botId)),
    settled(readPersonalDefault),
    organizationId === null
      ? Promise.resolve(null)
      : readOrgPolicy(organizationId),
    botId === null ? Promise.resolve(true) : readLimitKnown(botId),
  ]);
  return { override, personalDefault, org, limitKnown };
}

interface BotModeReads {
  readonly context: WorkspaceContext;
  readonly orgName: string | null;
  readonly inputs: BotModeInputs | null;
  readonly contextFailed: boolean;
  readonly retry: () => void;
}

function useConfirmedAccount(): string {
  return useWorkspaceContextStore((store) =>
    [
      store.messageOwner ?? '',
      ...store.state.organizations.map((organization) => organization.id),
    ].join('\n'),
  );
}

function useBotModeReads(botId: string | null, enabled: boolean): BotModeReads {
  const hydrated = useWorkspaceContextStore((store) => store.hydrated);
  const contextFailed = useWorkspaceContextStore(
    (store) => !store.hydrated && store.hydrateFailed,
  );
  const accountEpoch = useWorkspaceContextStore((store) => store.accountEpoch);
  const context = useWorkspaceContextStore(
    useShallow((store) => store.state.context),
  );
  const organizationId =
    context.kind === 'organization' ? context.organizationId : null;
  const confirmed = useConfirmedAccount();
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
    const stopBots = window.api.bots?.onChanged(load);
    window.addEventListener('focus', load);
    return (): void => {
      cancelled = true;
      stopPreferences();
      stopBots?.();
      window.removeEventListener('focus', load);
    };
  }, [
    enabled,
    hydrated,
    key,
    botId,
    organizationId,
    version,
    attempt,
    confirmed,
  ]);

  const retry = useCallback((): void => {
    const store = useWorkspaceContextStore.getState();
    if (!store.hydrated) void store.hydrate();
    setAttempt((value) => value + 1);
  }, []);
  return {
    context,
    orgName,
    inputs: reads?.key === key ? reads.inputs : null,
    contextFailed,
    retry,
  };
}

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
  readonly view: BotModeView | null;
  readonly limitKnown: boolean;
  readonly loadFailed: boolean;
  readonly readsFailed: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly retry: () => void;
  readonly save: (mode: BotMode | null) => void;
  readonly dismissFailure: () => void;
}

export function useDesktopBotMode(
  botId: string,
  enabled: boolean,
): DesktopBotModeState {
  const { context, orgName, inputs, contextFailed, retry } = useBotModeReads(
    botId,
    enabled,
  );
  const [saving, setSaving] = useState(false);
  const [failedOver, setFailedOver] = useState<
    readonly (BotMode | null | undefined)[] | null
  >(null);
  const [shown, show, drop] = useShownChoice<BotMode | null>(inputs);

  const stored = inputs?.override?.ok ? inputs.override.value : undefined;
  if (
    failedOver !== null &&
    stored !== undefined &&
    !failedOver.includes(stored)
  )
    setFailedOver(null);
  const saveFailed = failedOver !== null;

  const save = useCallback(
    (mode: BotMode | null): void => {
      setSaving(true);
      setFailedOver(null);
      show(mode);
      saveDesktopBotMode(botId, mode)
        .then((saved) => {
          if (saved !== mode) {
            drop();
            setFailedOver([stored, saved]);
          }
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          drop();
          setFailedOver([stored]);
        })
        .finally(() => {
          setSaving(false);
          noteBotModeSaved();
        });
    },
    [botId, show, drop, stored],
  );

  const dismissFailure = useCallback((): void => setFailedOver(null), []);

  const override = inputs?.override ?? null;
  const readsFailed =
    inputs !== null &&
    ((override !== null && !override.ok) || !inputs.personalDefault.ok);
  const loadFailed = (enabled && contextFailed) || readsFailed;
  let view: BotModeView | null = null;
  if (
    inputs !== null &&
    override !== null &&
    override.ok &&
    inputs.personalDefault.ok
  ) {
    const orgPolicy = inputs.org?.policy;
    const personalDefault = inputs.personalDefault.value;
    const resolverInput = {
      context,
      personalDefault,
      orgPolicy,
      readFailed: !inputs.limitKnown,
    };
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
  return {
    view,
    limitKnown: inputs?.limitKnown === true,
    loadFailed,
    readsFailed,
    saving,
    saveFailed,
    retry,
    save,
    dismissFailure,
  };
}

export interface DesktopBotModeDefaultsState {
  readonly value: BotMode | null;
  readonly loadFailed: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly retry: () => void;
  readonly save: (mode: BotMode) => void;
  readonly org: BotModeOrgValues | null;
}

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

export function useDesktopBotModes(
  botIds: readonly string[],
  enabled: boolean,
): ReadonlyMap<string, BotMode> {
  const hydrated = useWorkspaceContextStore((store) => store.hydrated);
  const accountEpoch = useWorkspaceContextStore((store) => store.accountEpoch);
  const organizationId = useWorkspaceContextStore((store) =>
    store.state.context.kind === 'organization'
      ? store.state.context.organizationId
      : null,
  );
  const confirmed = useConfirmedAccount();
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
      void Promise.all(
        wanted.map(async (botId) => ({
          botId,
          mode: await settled(() => readModeInForce(botId)),
        })),
      ).then((reads) => {
        if (cancelled || mine !== latest) return;
        const modes = new Map<string, BotMode>();
        for (const { botId, mode } of reads)
          if (mode.ok) modes.set(botId, mode.value);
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
  }, [enabled, hydrated, key, ids, version, confirmed]);

  return reads?.key === key ? reads.modes : NO_MODES;
}

const NO_MODES: ReadonlyMap<string, BotMode> = new Map();
