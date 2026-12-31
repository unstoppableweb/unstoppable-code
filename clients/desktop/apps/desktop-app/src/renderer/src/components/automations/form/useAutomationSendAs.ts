import { useCallback, useEffect, useMemo, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  choseOtherSignIn,
  isAutomationAccountUsable,
} from '@canopy/desktop-shared/lib/automation-accounts';
import {
  accountMcpConnectionForRef,
  accountMcpPinnedRef,
  accountMcpPinnedServerKey,
  isCustomAccountMcpServerKey,
  legacyAccountMcpConnectionId,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  isAccountMcpInstanceConfigId,
  type McpServerRef,
} from '@canopy/protocol/mcp-servers';
import { curatedMcpDesktopOnly } from '@canopy/protocol/mcp-catalog';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  excludeDisabledInstalledItems,
  installedItemKey,
} from '@canopy/protocol/installed-items';
import type { AccountMcpConnectionSummary } from '@canopy/execution-engine/types/mcp-servers';
import {
  automationSendAsConnectors,
  withAutomationSendAs,
  type AutomationSendAsConnector,
} from '@canopy/ui-app/capability';

export function useScheduledAdvisorPluginDefaults(active: boolean): {
  readonly defaults: ChatTabPluginSelections | undefined;
  readonly checking: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
} {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<
    | { attempt: number; status: 'ready'; defaults?: ChatTabPluginSelections }
    | { attempt: number; status: 'failed' }
  >();
  const retry = useCallback((): void => setAttempt((value) => value + 1), []);
  useEffect(() => {
    if (!active) {
      setResult(undefined);
      return;
    }
    let current = true;
    void window.api.loadPreferences({ view: 'persisted' }).then(
      (preferences): void => {
        if (!current) return;
        setResult(
          !preferences ||
            preferences.__error ||
            preferences.__preferencesUnconfirmed
            ? { attempt, status: 'failed' }
            : {
                attempt,
                status: 'ready',
                defaults: preferences.appAdvisorPluginSelections,
              },
        );
      },
      (error: unknown): void => {
        reportClientAppError(error);
        if (current) setResult({ attempt, status: 'failed' });
      },
    );
    return (): void => {
      current = false;
    };
  }, [active, attempt]);
  return {
    defaults:
      active && result?.status === 'ready' && result.attempt === attempt
        ? result.defaults
        : undefined,
    checking: active && result?.attempt !== attempt,
    failed: active && result?.status === 'failed',
    retry,
  };
}

const NO_BOT_DEFAULTS: ReadonlyMap<
  string,
  ChatTabPluginSelections | undefined
> = new Map();

async function readBotPluginDefaults(
  botId: string,
): Promise<ChatTabPluginSelections | undefined> {
  if (botId !== APP_ADVISOR_BOT_ID)
    return (await window.api.bots.loadSettings({ botId })).pluginSelections;
  const preferences = await window.api.loadPreferences({ view: 'persisted' });
  if (
    !preferences ||
    preferences.__error ||
    preferences.__preferencesUnconfirmed
  )
    throw new Error("Couldn't read the Orchestrator's defaults.");
  return preferences.appAdvisorPluginSelections;
}

export function useScheduledBotPluginDefaults(botIds: readonly string[]): {
  readonly defaults: ReadonlyMap<string, ChatTabPluginSelections | undefined>;
  readonly checking: boolean;
  readonly failed: boolean;
  readonly retry: () => void;
} {
  const key = [...new Set(botIds)].sort().join('\n');
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<
    | {
        key: string;
        attempt: number;
        status: 'ready';
        defaults: ReadonlyMap<string, ChatTabPluginSelections | undefined>;
      }
    | { key: string; attempt: number; status: 'failed' }
  >();
  const retry = useCallback((): void => setAttempt((value) => value + 1), []);
  useEffect(() => {
    if (key === '') {
      setResult(undefined);
      return;
    }
    let current = true;
    const ids = key.split('\n');
    void Promise.all(
      ids.map(async (id) => [id, await readBotPluginDefaults(id)] as const),
    ).then(
      (entries): void => {
        if (current)
          setResult({
            key,
            attempt,
            status: 'ready',
            defaults: new Map(entries),
          });
      },
      (error: unknown): void => {
        reportClientAppError(error);
        if (current) setResult({ key, attempt, status: 'failed' });
      },
    );
    return (): void => {
      current = false;
    };
  }, [key, attempt]);
  const settled =
    result !== undefined && result.key === key && result.attempt === attempt;
  return {
    defaults:
      settled && result.status === 'ready' ? result.defaults : NO_BOT_DEFAULTS,
    checking: key !== '' && !settled,
    failed: key !== '' && settled && result.status === 'failed',
    retry,
  };
}

async function pluginCuratedKeys(
  selections: ChatTabPluginSelections,
): Promise<string[]> {
  if (
    selections.pluginRefs.length === 0 &&
    selections.collectionIds.length === 0
  )
    return [];
  const { servers, discoveryIncomplete } = await window.mcpServers.listDetected(
    { selections },
  );
  if (discoveryIncomplete)
    throw new Error('Could not read marketplace connector inventory');
  return servers.flatMap((server) =>
    server.source === 'plugin' &&
    server.curatedKey !== undefined &&
    !choseOtherSignIn(server)
      ? [server.curatedKey]
      : [],
  );
}

async function collectionMcpRefs(
  collectionIds: readonly string[],
): Promise<McpServerRef[]> {
  const collections = await Promise.all(
    Array.from(new Set(collectionIds), (id) =>
      window.collections.loadCollection(id),
    ),
  );
  return collections.flatMap((collection) => collection?.mcpServers ?? []);
}

function canonicalAccountRefs(
  refs: readonly McpServerRef[],
  connections: readonly AccountMcpConnectionSummary[],
): McpServerRef[] {
  return refs.map((ref) => {
    if (legacyAccountMcpConnectionId(ref.serverId) === undefined) return ref;
    const row = accountMcpConnectionForRef(ref, connections);
    const pinnedKey = accountMcpPinnedServerKey(ref.serverId);
    return row
      ? { serverId: row.serverKey, configId: row.configId }
      : pinnedKey
        ? { serverId: pinnedKey, configId: `acct-missing:${ref.serverId}` }
        : ref;
  });
}

export function withPinnedAutomationSendAs(
  selections: ChatTabPluginSelections,
  serverKey: string,
  configId: string,
  connections: readonly AccountMcpConnectionSummary[],
): ChatTabPluginSelections {
  const accounts = connections.filter(
    (row) => row.serverKey === serverKey && row.kind === 'CURATED',
  );
  const chosen = accounts.find((row) => row.configId === configId);
  if (!chosen || !isAutomationAccountUsable(chosen)) return selections;
  const ids = new Set(accounts.map((row) => row.id));
  const refs = selections.mcpServerRefs ?? [];
  const next = withAutomationSendAs(
    {
      ...selections,
      mcpServerRefs: refs.filter(
        (ref) =>
          !ref.owner &&
          accountMcpPinnedServerKey(ref.serverId) !== serverKey &&
          !ids.has(legacyAccountMcpConnectionId(ref.serverId) ?? ''),
      ),
    },
    serverKey,
    configId,
    accounts.map((row) => row.configId),
  );
  return {
    ...next,
    mcpServerRefs: [
      ...next.mcpServerRefs.map((ref) =>
        ref.serverId === serverKey && ref.configId === configId
          ? accountMcpPinnedRef(chosen)
          : ref,
      ),
      ...refs.filter((ref) => ref.owner !== undefined),
    ],
  };
}

export function withInheritedAutomationSendAsPinned(
  selections: ChatTabPluginSelections,
  connectors: readonly AutomationSendAsConnector[],
  connections: readonly AccountMcpConnectionSummary[],
): ChatTabPluginSelections {
  return connectors.reduce((next, connector) => {
    const value = connector.value;
    if (
      value === null ||
      (next.mcpServerRefs ?? []).some(
        (ref) =>
          !ref.owner &&
          (accountMcpPinnedServerKey(ref.serverId) === connector.serverKey ||
            (ref.serverId === connector.serverKey && ref.configId === value)),
      )
    )
      return next;
    return withPinnedAutomationSendAs(
      next,
      connector.serverKey,
      value,
      connections,
    );
  }, selections);
}

export interface SendAsSelections {
  readonly own: ChatTabPluginSelections;
  readonly inherited?: ChatTabPluginSelections;
}

interface LoadedSendAs {
  readonly collectionRefs: readonly McpServerRef[];
  readonly pluginKeys: readonly string[];
}

async function loadSendAs(
  { own, inherited }: SendAsSelections,
  disabledKeys: readonly string[],
): Promise<LoadedSendAs> {
  const loaded = excludeDisabledInstalledItems(
    {
      collectionIds: [
        ...own.collectionIds,
        ...(inherited?.collectionIds ?? []),
      ],
      pluginRefs: [...own.pluginRefs, ...(inherited?.pluginRefs ?? [])],
      skillRefs: [],
    },
    disabledKeys,
  );
  const authPreferences =
    own.mcpHttpAuthPreferences ?? inherited?.mcpHttpAuthPreferences;
  const [collectionRefs, pluginKeys] = await Promise.all([
    collectionMcpRefs(loaded.collectionIds),
    pluginCuratedKeys({
      collectionIds: loaded.collectionIds,
      skillRefs: [],
      pluginRefs: loaded.pluginRefs,
      ...(authPreferences ? { mcpHttpAuthPreferences: authPreferences } : {}),
    }),
  ]);
  return { collectionRefs, pluginKeys };
}

type AuthPreferences = ChatTabPluginSelections['mcpHttpAuthPreferences'];

function authPreferencesOf({
  own,
  inherited,
}: SendAsSelections): AuthPreferences {
  return own.mcpHttpAuthPreferences ?? inherited?.mcpHttpAuthPreferences;
}

interface DeviceCandidates {
  readonly preferences: AuthPreferences;
  readonly refs: readonly McpServerRef[];
}

function deviceRefKey(
  { serverId, configId }: McpServerRef,
  preferences: AuthPreferences,
): string {
  return JSON.stringify([serverId, configId, preferences ?? null]);
}

function accountReplacementsFor(
  ref: McpServerRef,
  connections: readonly AccountMcpConnectionSummary[],
  requireUsableAccounts: boolean,
  curatedKeys?: ReadonlySet<string>,
): string[] {
  if (ref.owner) return [];
  const row = accountMcpConnectionForRef(ref, connections);
  const pinned = accountMcpPinnedServerKey(ref.serverId);
  if (pinned && !row) return [pinned];
  if (!requireUsableAccounts) return [];
  if (row && !isAutomationAccountUsable(row)) return [row.serverKey];
  if (!row && isAccountMcpInstanceConfigId(ref.configId)) return [ref.serverId];
  if (
    !row &&
    legacyAccountMcpConnectionId(ref.serverId) === undefined &&
    curatedKeys?.has(ref.serverId) === true &&
    !connections.some(
      (item) => item.kind === 'CURATED' && item.serverKey === ref.serverId,
    )
  )
    return [ref.serverId];
  return !row &&
    ref.configId === 'default' &&
    connections.some(
      (item) => item.kind === 'CURATED' && item.serverKey === ref.serverId,
    )
    ? [ref.serverId]
    : [];
}

export function isDroppedLegacyCustomAccountRef(
  ref: McpServerRef,
  connections: readonly AccountMcpConnectionSummary[],
): boolean {
  return (
    !ref.owner &&
    legacyAccountMcpConnectionId(ref.serverId) !== undefined &&
    accountMcpConnectionForRef(ref, connections)?.kind === 'CUSTOM'
  );
}

function mayBeDeviceServed(ref: McpServerRef): boolean {
  return (
    !ref.owner &&
    legacyAccountMcpConnectionId(ref.serverId) === undefined &&
    !isCustomAccountMcpServerKey(ref.serverId) &&
    !isAccountMcpInstanceConfigId(ref.configId)
  );
}

function loadKey({ own, inherited }: SendAsSelections): string {
  return JSON.stringify([
    own.collectionIds,
    own.pluginRefs,
    inherited?.collectionIds,
    inherited?.pluginRefs,
    own.mcpHttpAuthPreferences ?? inherited?.mcpHttpAuthPreferences,
  ]);
}

export function useSendAsConnectorLists(
  entries: readonly SendAsSelections[],
  active: boolean,
  {
    canonicalizeLegacyRefs = false,
    requireUsableAccounts = false,
    requireUsableImplicitAccounts = requireUsableAccounts,
    dropsLegacyCustomAccounts = false,
  }: {
    canonicalizeLegacyRefs?: boolean;
    requireUsableAccounts?: boolean;
    dropsLegacyCustomAccounts?: boolean;
    requireUsableImplicitAccounts?: boolean;
  } = {},
): SendAsConnectorLists {
  const [connections, setConnections] = useState<
    readonly AccountMcpConnectionSummary[]
  >([]);
  const [accountRead, setAccountRead] = useState<
    'pending' | 'ready' | 'failed'
  >('pending');
  const [accountAttempt, setAccountAttempt] = useState(0);
  const retryAccounts = useCallback((): void => {
    setAccountRead('pending');
    setAccountAttempt((attempt) => attempt + 1);
  }, []);
  const [disabledKeys, setDisabledKeys] = useState<readonly string[] | null>(
    null,
  );
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly values: readonly LoadedSendAs[];
    readonly attempt: number;
    readonly failed: boolean;
  }>({ key: '', values: [], attempt: -1, failed: false });
  const [curated, setCurated] = useState<{
    readonly attempt: number;
    readonly keys: ReadonlySet<string>;
    readonly failed: boolean;
  }>({ attempt: -1, keys: new Set(), failed: false });
  useEffect(() => {
    if (!active || !requireUsableAccounts) return;
    let current = true;
    void window.mcpServers.listCurated().then(
      ({ servers }): void => {
        if (current)
          setCurated({
            attempt: accountAttempt,
            keys: new Set(
              servers.flatMap((server) =>
                curatedMcpDesktopOnly(server) ? [] : [server.key],
              ),
            ),
            failed: false,
          });
      },
      (error: unknown): void => {
        reportClientAppError(error);
        if (current)
          setCurated({
            attempt: accountAttempt,
            keys: new Set(),
            failed: true,
          });
      },
    );
    return (): void => {
      current = false;
    };
  }, [active, requireUsableAccounts, accountAttempt]);
  const curatedCurrent =
    !requireUsableAccounts || curated.attempt === accountAttempt;
  const curatedKeys = curatedCurrent ? curated.keys : undefined;

  useEffect(() => {
    if (!active) return;
    let current = true;
    const read = (): void => {
      window.installedItems
        .listStatus()
        .then(({ items }): void => {
          if (!current) return;
          setDisabledKeys(
            items.flatMap((item) =>
              item.status === 'disabled' && item.target.kind !== 'mcp-server'
                ? [installedItemKey(item.target)]
                : [],
            ),
          );
        })
        .catch((error: unknown): void => {
          reportClientAppError(error);
          if (current) setDisabledKeys([]);
        });
    };
    read();
    const unsubscribe = window.installedItems.onChanged(read);
    return (): void => {
      current = false;
      unsubscribe();
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    let current = true;
    let latest = 0;
    const read = (): void => {
      const request = ++latest;
      setAccountRead('pending');
      window.mcpServers
        .listAccountConnections()
        .then((rows): void => {
          if (!current || request !== latest) return;
          setConnections(rows);
          setAccountRead('ready');
        })
        .catch((error: unknown): void => {
          reportClientAppError(error);
          if (current && request === latest) setAccountRead('failed');
        });
    };
    read();
    const unsubscribe = window.mcpServers.onAuthChanged?.(read);
    return (): void => {
      current = false;
      unsubscribe?.();
    };
  }, [active, accountAttempt]);

  const key = JSON.stringify(entries.map(loadKey));
  const [loadInput, setLoadInput] = useState({ key, entries });
  if (loadInput.key !== key) setLoadInput({ key, entries });
  useEffect(() => {
    if (!active || disabledKeys === null) return;
    let current = true;
    void Promise.all(
      loadInput.entries.map((entry) => loadSendAs(entry, disabledKeys)),
    ).then(
      (values): void => {
        if (current)
          setLoaded({
            key: loadInput.key,
            values,
            attempt: accountAttempt,
            failed: false,
          });
      },
      (error: unknown): void => {
        reportClientAppError(error);
        if (current)
          setLoaded({
            key: loadInput.key,
            values: [],
            attempt: accountAttempt,
            failed: true,
          });
      },
    );
    return (): void => {
      current = false;
    };
  }, [active, disabledKeys, loadInput, accountAttempt]);

  const accountsFailed = active && accountRead === 'failed';
  const loadedCurrent = loaded.key === key && loaded.attempt === accountAttempt;
  const loadFailed = active && loadedCurrent && loaded.failed;

  const deviceCandidates = useMemo((): DeviceCandidates[] => {
    if (!active || !requireUsableAccounts || !loadedCurrent) return [];
    const groups = new Map<
      string,
      { preferences: AuthPreferences; refs: Map<string, McpServerRef> }
    >();
    entries.forEach((entry, index) => {
      const preferences = authPreferencesOf(entry);
      const group = groups.get(JSON.stringify(preferences ?? null)) ?? {
        preferences,
        refs: new Map<string, McpServerRef>(),
      };
      for (const ref of [
        ...(entry.own.mcpServerRefs ?? []),
        ...(entry.inherited?.mcpServerRefs ?? []),
        ...(loaded.values[index]?.collectionRefs ?? []),
      ]) {
        if (
          mayBeDeviceServed(ref) &&
          (accountReplacementsFor(ref, connections, true, curatedKeys).length >
            0 ||
            connections.some(
              (row) => row.kind === 'CURATED' && row.serverKey === ref.serverId,
            ))
        )
          group.refs.set(deviceRefKey(ref, preferences), {
            serverId: ref.serverId,
            configId: ref.configId,
          });
      }
      if (group.refs.size > 0)
        groups.set(JSON.stringify(preferences ?? null), group);
    });
    return [...groups.values()].map(({ preferences, refs }) => ({
      preferences,
      refs: [...refs.values()],
    }));
  }, [
    active,
    requireUsableAccounts,
    loadedCurrent,
    entries,
    loaded,
    connections,
    curatedKeys,
  ]);
  const deviceKey = JSON.stringify(
    deviceCandidates.flatMap(({ preferences, refs }) =>
      refs.map((ref) => deviceRefKey(ref, preferences)),
    ),
  );
  const [deviceInput, setDeviceInput] = useState({
    key: deviceKey,
    groups: deviceCandidates,
  });
  if (deviceInput.key !== deviceKey)
    setDeviceInput({ key: deviceKey, groups: deviceCandidates });
  const [deviceServed, setDeviceServed] = useState<{
    readonly key: string;
    readonly attempt: number;
    readonly refs: ReadonlySet<string>;
    readonly off: ReadonlySet<string>;
    readonly failed: boolean;
  }>({ key: '', attempt: -1, refs: new Set(), off: new Set(), failed: false });
  useEffect(() => {
    if (deviceInput.groups.length === 0) return;
    let current = true;
    void Promise.all(
      deviceInput.groups.map(({ preferences, refs }) =>
        window.mcpServers
          .listDetected({
            selections: {
              ...emptyPluginSelections(),
              mcpServerRefs: [...refs],
              ...(preferences ? { mcpHttpAuthPreferences: preferences } : {}),
            },
          })
          .then(({ servers }): { served: string[]; off: string[] } | null => {
            const served: string[] = [];
            const off: string[] = [];
            for (const server of servers) {
              if (
                server.standaloneAccountFallback ||
                server.serverId === undefined ||
                server.configId === undefined
              )
                continue;
              const refKey = deviceRefKey(
                { serverId: server.serverId, configId: server.configId },
                preferences,
              );
              if (!server.enabled) off.push(refKey);
              else if (server.authHandler !== 'account') served.push(refKey);
            }
            return { served, off };
          })
          .catch((error: unknown): null => {
            reportClientAppError(error);
            return null;
          }),
      ),
    ).then((served): void => {
      if (current)
        setDeviceServed({
          key: deviceInput.key,
          attempt: accountAttempt,
          refs: new Set(served.flatMap((group) => group?.served ?? [])),
          off: new Set(served.flatMap((group) => group?.off ?? [])),
          failed: served.includes(null),
        });
    });
    return (): void => {
      current = false;
    };
  }, [deviceInput, accountAttempt]);
  const deviceCurrent =
    deviceCandidates.length === 0 ||
    (deviceServed.key === deviceKey && deviceServed.attempt === accountAttempt);
  const deviceRefs = deviceCurrent ? deviceServed.refs : undefined;
  const deviceOff = deviceCurrent ? deviceServed.off : undefined;
  const discoveryFailed =
    loadFailed ||
    (active && requireUsableAccounts && curatedCurrent && curated.failed) ||
    (active &&
      deviceCandidates.length > 0 &&
      deviceCurrent &&
      deviceServed.failed);

  const ready =
    active &&
    loadedCurrent &&
    curatedCurrent &&
    deviceCurrent &&
    (!requireUsableAccounts || !discoveryFailed) &&
    (accountRead === 'ready' || (!requireUsableAccounts && accountsFailed));
  const lists = useMemo(
    (): AutomationSendAsConnector[][] =>
      entries.map((entry, index) => {
        if (!active) return [];
        const values = loadedCurrent ? loaded.values[index] : undefined;
        const personal = (
          list: readonly McpServerRef[] | undefined,
        ): McpServerRef[] => (list ?? []).filter((ref) => !ref.owner);
        const refs = (
          list: readonly McpServerRef[] | undefined,
        ): McpServerRef[] =>
          canonicalizeLegacyRefs
            ? canonicalAccountRefs(personal(list), connections)
            : personal(list);
        const preferences = authPreferencesOf(entry);
        const loads = (ref: McpServerRef): boolean =>
          !(
            mayBeDeviceServed(ref) &&
            deviceOff?.has(deviceRefKey(ref, preferences)) === true
          );
        const own = (entry.own.mcpServerRefs ?? []).filter(
          (ref) =>
            loads(ref) &&
            !(
              dropsLegacyCustomAccounts &&
              isDroppedLegacyCustomAccountRef(ref, connections)
            ),
        );
        const inherited = (entry.inherited?.mcpServerRefs ?? []).filter(loads);
        const collection = (values?.collectionRefs ?? []).filter(loads);
        const accountFor = (
          ref: McpServerRef,
        ): AccountMcpConnectionSummary | undefined =>
          ref.owner ? undefined : accountMcpConnectionForRef(ref, connections);
        const chosen = new Set(
          own.flatMap((ref) => {
            const row = accountFor(ref);
            return row?.kind === 'CURATED' && isAutomationAccountUsable(row)
              ? [row.serverKey]
              : [];
          }),
        );
        const served = (ref: McpServerRef): boolean =>
          mayBeDeviceServed(ref) &&
          deviceRefs?.has(deviceRefKey(ref, preferences)) === true;
        const replacementFor = (ref: McpServerRef): string[] =>
          served(ref)
            ? []
            : accountReplacementsFor(
                ref,
                connections,
                requireUsableAccounts,
                curatedKeys,
              );
        const needsReplacement = new Set(own.flatMap(replacementFor));
        if (requireUsableAccounts) {
          for (const key of [
            ...(requireUsableImplicitAccounts ? inherited : []),
            ...collection,
          ].flatMap(replacementFor)) {
            if (!chosen.has(key)) needsReplacement.add(key);
          }
          for (const key of requireUsableImplicitAccounts
            ? (values?.pluginKeys ?? [])
            : []) {
            const accounts = connections.filter(
              (row) => row.kind === 'CURATED' && row.serverKey === key,
            );
            if (
              accounts.length > 0 &&
              !accounts.some(isAutomationAccountUsable)
            )
              needsReplacement.add(key);
          }
        }
        const connectors = automationSendAsConnectors({
          ownRefs: refs(own),
          inheritedRefs: refs(inherited),
          collectionRefs: requireUsableAccounts
            ? refs(collection)
            : personal(collection),
          pluginCuratedKeys: values?.pluginKeys ?? [],
          connections,
          needsReplacement,
        });
        if (!requireUsableAccounts) return connectors;
        const deviceOnly = (serverKey: string): boolean => {
          const named = [...own, ...inherited, ...collection].filter(
            (ref) =>
              !ref.owner &&
              (ref.serverId === serverKey ||
                accountMcpPinnedServerKey(ref.serverId) === serverKey),
          );
          return (
            named.length > 0 &&
            named.every(served) &&
            !needsReplacement.has(serverKey) &&
            !(values?.pluginKeys ?? []).includes(serverKey)
          );
        };
        const implicitOnly = (serverKey: string): boolean =>
          !requireUsableImplicitAccounts &&
          ![...own, ...collection].some(
            (ref) =>
              !ref.owner &&
              (ref.serverId === serverKey ||
                accountMcpPinnedServerKey(ref.serverId) === serverKey ||
                accountFor(ref)?.serverKey === serverKey),
          );
        for (let i = connectors.length - 1; i >= 0; i -= 1) {
          const connector = connectors[i];
          if (connector && deviceOnly(connector.serverKey))
            connectors.splice(i, 1);
        }
        for (const key of needsReplacement) {
          if (!connectors.some((connector) => connector.serverKey === key))
            connectors.push({
              serverKey: key,
              connector:
                connections.find((row) => row.serverKey === key)?.displayName ??
                key,
              accounts: [],
              value: null,
            });
        }
        return connectors.flatMap((connector) => {
          const accounts = connector.accounts.filter((account) =>
            connections.some(
              (row) =>
                row.kind === 'CURATED' &&
                row.serverKey === connector.serverKey &&
                row.configId === account.configId &&
                isAutomationAccountUsable(row),
            ),
          );
          const value = accounts.some(
            (account) => account.configId === connector.value,
          )
            ? connector.value
            : null;
          if (implicitOnly(connector.serverKey) && value === null)
            return accounts.length === 0
              ? []
              : [{ ...connector, accounts, value, optional: true }];
          return [{ ...connector, accounts, value }];
        });
      }),
    [
      active,
      entries,
      loaded,
      loadedCurrent,
      connections,
      canonicalizeLegacyRefs,
      requireUsableAccounts,
      requireUsableImplicitAccounts,
      dropsLegacyCustomAccounts,
      deviceRefs,
      deviceOff,
      curatedKeys,
    ],
  );
  return {
    lists,
    ready,
    connections,
    accountsFailed,
    discoveryFailed,
    retryAccounts,
  };
}

export interface SendAsConnectorLists {
  readonly lists: readonly AutomationSendAsConnector[][];
  readonly ready: boolean;
  readonly connections: readonly AccountMcpConnectionSummary[];
  readonly accountsFailed: boolean;
  readonly discoveryFailed: boolean;
  readonly retryAccounts: () => void;
}

export function useAutomationSendAs(
  selections: ChatTabPluginSelections,
  inherited: ChatTabPluginSelections | undefined,
  active: boolean,
  options?: {
    canonicalizeLegacyRefs?: boolean;
    requireUsableAccounts?: boolean;
    dropsLegacyCustomAccounts?: boolean;
  },
): {
  connectors: AutomationSendAsConnector[];
  ready: boolean;
  connections: readonly AccountMcpConnectionSummary[];
  accountsFailed: boolean;
  discoveryFailed: boolean;
  retryAccounts: () => void;
} {
  const entries = useMemo(
    (): SendAsSelections[] => [
      { own: selections, ...(inherited ? { inherited } : {}) },
    ],
    [selections, inherited],
  );
  const { lists, ...state } = useSendAsConnectorLists(entries, active, options);
  return { connectors: lists[0] ?? [], ...state };
}
