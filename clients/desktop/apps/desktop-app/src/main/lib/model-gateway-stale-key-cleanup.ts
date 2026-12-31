import { createHash } from 'node:crypto';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import { aiGatewayListSchema } from '@canopy/protocol/model-gateway';
import {
  peekCanopyCloudAccount,
  peekCanopyCloudAccountId,
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  subscribeCanopyCloudAccountConfirmations,
  type CanopyCloudAccountEntry,
} from './canopy-cloud-account-store';
import { logMainProcessWarn } from './main-process-logging';

export interface StaleGatewayEndpoint {
  accountId: string;
  organizationId: string;
  baseUrlFingerprint: string;
  gatewayId?: string;
  wasDefault?: boolean;
  confirmRemoval?: boolean;
  removedGateway?: boolean;
}

export interface PersonalGatewayList {
  readonly organizationId: string;
  readonly gateways: readonly { gatewayId: string; baseUrl: string }[];
}

type GatewayEntry = Pick<
  CanopyCloudAccountEntry,
  | 'account'
  | 'capabilities'
  | 'personalOrganizationId'
  | 'personalModelGateway'
  | 'personalModelGateways'
  | 'personalModelGatewayConfig'
  | 'enforcedSettings'
  | 'organizationModelGatewayConfigs'
>;

export function gatewayUrlFingerprint(baseUrl: string): string | null {
  const normalized = normalizeModelGatewayBaseUrl(baseUrl);
  return normalized === null
    ? null
    : createHash('sha256').update(normalized).digest('hex');
}

interface SavedFingerprint {
  organizationId: string;
  baseUrlFingerprint: string;
  gatewayId?: string;
  wasDefault?: boolean;
  confirmRemoval?: boolean;
}

function listsGateways(entry: GatewayEntry): boolean {
  return entry.capabilities?.includes(AI_GATEWAY_LIST_CAPABILITY) === true;
}

function savedFingerprints(entry: GatewayEntry): SavedFingerprint[] {
  const fingerprints: SavedFingerprint[] = [];
  const personal = entry.personalModelGatewayConfig;
  const personalId = normalizeUuid(personal?.organizationId);
  const personalFingerprint = personal?.baseUrl
    ? gatewayUrlFingerprint(personal.baseUrl)
    : null;
  if (personalId && personalFingerprint)
    fingerprints.push({
      organizationId: personalId,
      baseUrlFingerprint: personalFingerprint,
    });
  if (personalId && listsGateways(entry))
    entry.personalModelGateways?.forEach((route, position) => {
      const fingerprint = gatewayUrlFingerprint(route.baseUrl);
      if (!route.gatewayId || !fingerprint) return;
      fingerprints.push({
        organizationId: personalId,
        baseUrlFingerprint: fingerprint,
        gatewayId: route.gatewayId,
        wasDefault: position === 0,
        confirmRemoval: true,
      });
    });
  entry.organizationModelGatewayConfigs?.forEach((config) => {
    const id = normalizeUuid(config.organizationId);
    if (!id || !config.configured || !config.baseUrlFingerprint) return;
    if (config.gateways) {
      config.gateways.forEach((gateway, position) =>
        fingerprints.push({
          organizationId: id,
          baseUrlFingerprint: gateway.baseUrlFingerprint,
          gatewayId: gateway.gatewayId,
          wasDefault: position === 0,
        }),
      );
      return;
    }
    fingerprints.push({
      organizationId: id,
      baseUrlFingerprint: config.baseUrlFingerprint,
    });
  });
  return fingerprints;
}

export function reportedGatewayFingerprint(
  next: GatewayEntry,
  organizationId: string,
  gatewayId?: string,
): string | null | undefined {
  if (organizationId === normalizeUuid(next.personalOrganizationId)) {
    const config = next.personalModelGatewayConfig;
    if (!config) return undefined;
    if (gatewayId !== undefined) {
      if (!listsGateways(next)) return undefined;
      if (!next.personalModelGateways && next.personalModelGateway)
        return undefined;
      const route = next.personalModelGateways?.find(
        (candidate) => candidate.gatewayId === gatewayId,
      );
      return route ? gatewayUrlFingerprint(route.baseUrl) : null;
    }
    if (!config.baseUrl) return null;
    if (listsGateways(next)) return undefined;
    return gatewayUrlFingerprint(config.baseUrl);
  }
  const configs = next.organizationModelGatewayConfigs;
  if (!configs) return undefined;
  const config = configs.find(
    (candidate) => normalizeUuid(candidate.organizationId) === organizationId,
  );
  if (!config?.configured) return null;
  if (gatewayId === undefined) return config.baseUrlFingerprint ?? null;
  if (!config.gateways) return undefined;
  return (
    config.gateways.find((gateway) => gateway.gatewayId === gatewayId)
      ?.baseUrlFingerprint ?? null
  );
}

export function planStaleGatewayKeyCleanup(
  previous: GatewayEntry | null,
  next: GatewayEntry | null,
): StaleGatewayEndpoint[] {
  const accountId = next?.account?.id.trim();
  if (!previous || !next || !accountId) return [];
  if (previous.account?.id.trim() !== accountId) return [];
  const stale: StaleGatewayEndpoint[] = [];
  for (const saved of savedFingerprints(previous)) {
    const reported = reportedGatewayFingerprint(
      next,
      saved.organizationId,
      saved.gatewayId,
    );
    if (reported === undefined || reported === saved.baseUrlFingerprint)
      continue;
    if (saved.confirmRemoval && reported === null) continue;
    stale.push({ accountId, ...saved });
  }
  return stale;
}

export async function planPersonalGatewayKeyReconciliation(
  entry: GatewayEntry | null,
  heldGatewayIds: (
    accountId: string,
    organizationId: string,
  ) => Promise<readonly string[]>,
): Promise<StaleGatewayEndpoint[]> {
  const accountId = entry?.account?.id.trim();
  const organizationId = normalizeUuid(entry?.personalOrganizationId);
  if (!entry || !accountId || !organizationId || !listsGateways(entry))
    return [];
  if (!entry.personalModelGateways && entry.personalModelGateway) return [];
  const switchedOn = new Set(
    (entry.personalModelGateways ?? []).flatMap((route) =>
      route.gatewayId ? [route.gatewayId] : [],
    ),
  );
  return (await heldGatewayIds(accountId, organizationId))
    .filter((gatewayId) => !switchedOn.has(gatewayId))
    .map((gatewayId) => ({
      accountId,
      organizationId,
      baseUrlFingerprint: '',
      gatewayId,
      confirmRemoval: true,
      removedGateway: true,
    }));
}

async function readPersonalGatewayList(
  accountId: string,
): Promise<PersonalGatewayList> {
  const [{ acquireSettingsBridgeSession }, { executeSettingsOperation }] =
    await Promise.all([
      import('../canopy-cloud/settings-session'),
      import('../canopy-cloud/settings-client'),
    ]);
  const session = await acquireSettingsBridgeSession(accountId);
  await session.ensureReady();
  return aiGatewayListSchema.parse(
    await executeSettingsOperation(
      session,
      'account.settings.ai-gateways.list',
      {},
    ),
  );
}

type StaleKeyClearOutcome = 'kept' | 'cleared' | 'settled' | 'blocked';

const MAX_BLOCKED_CLEAR_RETRIES = 3;

function subscribeDaemonCatchUp(listener: () => void): () => void {
  let live = true;
  const stops: (() => void)[] = [];
  void Promise.all([
    import('../canopy-runtime/electron-daemon-model-gateway-custody-access'),
    import('../canopy-cloud/daemon-account-provisioning'),
  ]).then(
    ([
      { subscribeModelGatewayCustodyChanges },
      { subscribeDaemonCloudAccountReconciled },
    ]) => {
      if (!live) return;
      stops.push(
        subscribeDaemonCloudAccountReconciled(listener),
        subscribeModelGatewayCustodyChanges((event) => {
          if (event.family !== 'local-model-gateway') listener();
        }),
      );
    },
    () => undefined,
  );
  return (): void => {
    live = false;
    for (const stop of stops.splice(0)) stop();
  };
}

function staleIn(
  current: GatewayEntry | null,
  endpoint: StaleGatewayEndpoint,
): boolean {
  if (!current || current.account?.id.trim() !== endpoint.accountId)
    return false;
  if (endpoint.removedGateway) {
    if (
      normalizeUuid(current.personalOrganizationId) !== endpoint.organizationId
    )
      return true;
    const routes = current.personalModelGateways?.length
      ? current.personalModelGateways
      : current.personalModelGateway
        ? [current.personalModelGateway]
        : [];
    const removed = normalizeUuid(endpoint.gatewayId) ?? endpoint.gatewayId;
    return !routes.some(
      (route) =>
        (normalizeUuid(route.gatewayId) ?? route.gatewayId) === removed,
    );
  }
  const reported = reportedGatewayFingerprint(
    current,
    endpoint.organizationId,
    endpoint.gatewayId,
  );
  return reported !== undefined && reported !== endpoint.baseUrlFingerprint;
}

async function staleNow(endpoint: StaleGatewayEndpoint): Promise<boolean> {
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') throw new Error('The account could not be read');
  return staleIn(read.entry, endpoint);
}

function listVerdict(
  list: PersonalGatewayList,
  endpoint: StaleGatewayEndpoint,
): 'kept' | 'settled' | 'clear' {
  if (normalizeUuid(list.organizationId) !== endpoint.organizationId)
    return 'settled';
  const listed = list.gateways.find(
    (gateway) => normalizeUuid(gateway.gatewayId) === endpoint.gatewayId,
  );
  if (!listed) return 'clear';
  return endpoint.removedGateway === true ||
    gatewayUrlFingerprint(listed.baseUrl) === endpoint.baseUrlFingerprint
    ? 'kept'
    : 'clear';
}

async function clearStaleEndpoint(
  endpoint: StaleGatewayEndpoint,
  readList: (accountId: string) => Promise<PersonalGatewayList>,
): Promise<StaleKeyClearOutcome> {
  if (endpoint.confirmRemoval) {
    const verdict = listVerdict(await readList(endpoint.accountId), endpoint);
    if (verdict !== 'clear') return verdict;
  }
  const { clearRemovedModelGatewayKeys } = await import('../ipc/settings');
  const outcome = await clearRemovedModelGatewayKeys(
    endpoint.organizationId,
    endpoint.accountId,
    endpoint.removedGateway ? undefined : endpoint.baseUrlFingerprint,
    endpoint.gatewayId === undefined
      ? undefined
      : {
          gatewayId: endpoint.gatewayId,
          wasDefault: endpoint.wasDefault,
          ...(endpoint.removedGateway ? { removed: true } : {}),
        },
    () => staleNow(endpoint),
  );
  if (outcome === 'current') return 'settled';
  return outcome === 'kept' && (await staleNow(endpoint))
    ? 'blocked'
    : 'cleared';
}

async function heldPersonalGatewayIds(
  accountId: string,
  organizationId: string,
): Promise<readonly string[]> {
  const { listModelGatewayCredentialGatewayIdsInDaemon } =
    await import('../canopy-runtime/electron-daemon-model-gateway-custody-access');
  return (
    await listModelGatewayCredentialGatewayIdsInDaemon({
      accountId,
      organizationId,
    })
  ).gatewayIds;
}

async function claimLegacyKeys(entry: GatewayEntry | null): Promise<void> {
  if (!entry || !listsGateways(entry)) return;
  const accountId = entry.account?.id.trim();
  if (!accountId) return;
  const [
    { claimLegacyModelGatewayCredentialsInDaemon },
    { legacyClaimDefaults },
  ] = await Promise.all([
    import('../canopy-runtime/electron-daemon-model-gateway-custody-access'),
    import('./model-gateway-credential-store'),
  ]);
  await claimLegacyModelGatewayCredentialsInDaemon({
    expectedAccountId: accountId,
    defaults: legacyClaimDefaults(entry).filter((named) =>
      /^[a-f0-9]{64}$/.test(named.baseUrlFingerprint),
    ),
  });
}

async function initialEntry(): Promise<CanopyCloudAccountEntry | null> {
  if (peekCanopyCloudAccountId() !== undefined) return peekCanopyCloudAccount();
  const read = await readCanopyCloudAccountWithStatus();
  return read.status === 'ok' ? read.entry : null;
}

export function startModelGatewayStaleKeyCleanup(
  options: {
    readonly clear?: (
      endpoint: StaleGatewayEndpoint,
      readList: (accountId: string) => Promise<PersonalGatewayList>,
    ) => Promise<StaleKeyClearOutcome>;
    readonly claim?: (entry: GatewayEntry | null) => Promise<void>;
    readonly readPersonalGatewayList?: (
      accountId: string,
    ) => Promise<PersonalGatewayList>;
    readonly heldGatewayIds?: (
      accountId: string,
      organizationId: string,
    ) => Promise<readonly string[]>;
    readonly onPassSettled?: () => void;
    readonly subscribeCustodyChanges?: (listener: () => void) => () => void;
  } = {},
): () => void {
  const clear = options.clear ?? clearStaleEndpoint;
  const claim = options.claim ?? claimLegacyKeys;
  const readList = options.readPersonalGatewayList ?? readPersonalGatewayList;
  const held = options.heldGatewayIds ?? heldPersonalGatewayIds;
  const subscribeCustody =
    options.subscribeCustodyChanges ?? subscribeDaemonCatchUp;
  const keptOff = new Set<string>();
  const offKey = (accountId: string, gatewayId: string): string =>
    JSON.stringify([accountId, gatewayId]);
  const reconcile = async (
    entry: GatewayEntry | null,
  ): Promise<StaleGatewayEndpoint[]> => {
    const accountId = entry?.account?.id.trim();
    if (accountId)
      for (const route of entry?.personalModelGateways ?? [])
        if (route.gatewayId) keptOff.delete(offKey(accountId, route.gatewayId));
    const planned = await planPersonalGatewayKeyReconciliation(
      entry,
      held,
    ).catch(() => []);
    return planned.filter(
      (endpoint) =>
        !endpoint.gatewayId ||
        !keptOff.has(offKey(endpoint.accountId, endpoint.gatewayId)),
    );
  };
  const pending = new Map<string, StaleGatewayEndpoint>();
  const blockedRetries = new Map<string, number>();
  const endpointKey = (endpoint: StaleGatewayEndpoint): string =>
    JSON.stringify([
      endpoint.accountId,
      endpoint.organizationId,
      endpoint.baseUrlFingerprint,
      endpoint.gatewayId ?? null,
      endpoint.removedGateway === true,
    ]);
  const parked = (key: string): boolean =>
    (blockedRetries.get(key) ?? 0) > MAX_BLOCKED_CLEAR_RETRIES;
  let custodyWatch: (() => void) | null = null;
  let custodyPassQueued = false;
  let stopped = false;
  const attempt = async (
    endpoints: readonly StaleGatewayEndpoint[],
    accountId: string | undefined,
    confirmation = false,
  ): Promise<void> => {
    const lists = new Map<string, Promise<PersonalGatewayList>>();
    const readOnce = (owner: string): Promise<PersonalGatewayList> => {
      const read = lists.get(owner) ?? readList(owner);
      lists.set(owner, read);
      return read;
    };
    const unique = new Map<string, StaleGatewayEndpoint>();
    for (const endpoint of endpoints)
      unique.set(endpointKey(endpoint), endpoint);
    for (const [key, endpoint] of unique) {
      if (endpoint.accountId !== accountId) {
        pending.delete(key);
        blockedRetries.delete(key);
        continue;
      }
      if (confirmation && parked(key)) continue;
      try {
        const outcome = await clear(endpoint, readOnce);
        if (outcome === 'blocked') {
          blockedRetries.set(key, (blockedRetries.get(key) ?? 0) + 1);
          pending.set(key, endpoint);
          continue;
        }
        blockedRetries.delete(key);
        if (outcome === 'kept' && endpoint.removedGateway && endpoint.gatewayId)
          keptOff.add(offKey(endpoint.accountId, endpoint.gatewayId));
        pending.delete(key);
      } catch (error) {
        pending.set(key, endpoint);
        logMainProcessWarn('[model-gateway] Stale gateway key clear failed', {
          organizationId: endpoint.organizationId,
          errorName:
            error instanceof Error ? error.constructor.name : typeof error,
        });
      }
    }
    watchCustodyWhileParked();
  };
  const retryParked = (): void => {
    if (custodyPassQueued) return;
    custodyPassQueued = true;
    latest = latest.then(async (previous) => {
      custodyPassQueued = false;
      const endpoints = [...pending].flatMap(([key, endpoint]) =>
        parked(key) ? [endpoint] : [],
      );
      if (endpoints.length === 0) return previous;
      await attempt(endpoints, previous?.account?.id.trim());
      return settled(previous);
    });
  };
  function watchCustodyWhileParked(): void {
    const any = [...pending.keys()].some(parked);
    if (any && !custodyWatch && !stopped)
      custodyWatch = subscribeCustody(retryParked);
    else if (!any && custodyWatch) {
      custodyWatch();
      custodyWatch = null;
    }
  }
  const settled = <T>(value: T): T => {
    options.onPassSettled?.();
    return value;
  };
  let latest: Promise<GatewayEntry | null> = initialEntry()
    .then(async (entry) => {
      await claim(entry).catch(() => undefined);
      await attempt(await reconcile(entry), entry?.account?.id.trim());
      return entry;
    })
    .catch(() => null)
    .then(settled);
  const unsubscribeChanges = subscribeCanopyCloudAccountChanges((next) => {
    latest = latest.then(async (previous) => {
      await claim(previous).catch(() => undefined);
      await claim(next).catch(() => undefined);
      await attempt(
        [
          ...pending.values(),
          ...planStaleGatewayKeyCleanup(previous, next),
          ...(await reconcile(next)),
        ],
        next?.account?.id.trim(),
      );
      return settled(next);
    });
  });
  const unsubscribeConfirmations = subscribeCanopyCloudAccountConfirmations(
    () => {
      if (![...pending.keys()].some((key) => !parked(key))) return;
      latest = latest.then(async (previous) => {
        await attempt(
          [...pending.values()],
          previous?.account?.id.trim(),
          true,
        );
        return settled(previous);
      });
    },
  );
  return (): void => {
    stopped = true;
    unsubscribeChanges();
    unsubscribeConfirmations();
    custodyWatch?.();
    custodyWatch = null;
  };
}
