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
import { MODEL_GATEWAY_OWNED_CUSTODY } from './model-gateway-owned-custody';

export interface StaleGatewayEndpoint {
  accountId: string;
  organizationId: string;
  /** Fingerprint of the URL the gateway left; see {@link gatewayUrlFingerprint}. */
  baseUrlFingerprint: string;
  /**
   * The gateway that left it, from a server that lists gateways
   * (CAN-10012): only its keys go, never another gateway's at that URL.
   */
  gatewayId?: string;
  /** That gateway was the owner's default before the change. */
  wasDefault?: boolean;
  /**
   * The account lists only switched-on Personal gateways, so a gateway
   * missing from it may only be off: the clear first confirms the owner's
   * gateway list no longer has it at that URL.
   */
  confirmRemoval?: boolean;
  /**
   * The gateway holds keys here but the account doesn't list it switched
   * on: once its owner's list confirms it is gone, every key of it goes.
   */
  removedGateway?: boolean;
}

/** The owner's Personal gateways, as `account.settings.ai-gateways.list` reads. */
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

/**
 * The fingerprint the account reports for an organization gateway's URL: the
 * lowercase hex SHA-256 of the normalized URL, or null for an unusable URL.
 */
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

/** Whether the server lists several gateways per owner (CAN-10011). */
function listsGateways(entry: GatewayEntry): boolean {
  return entry.capabilities?.includes(AI_GATEWAY_LIST_CAPABILITY) === true;
}

/**
 * Each gateway's saved URL fingerprint, as the configuration fields of
 * `entry` report it. An organization that lists its gateways reports each
 * one; otherwise the default stands for the owner. An entry cached before
 * those fields reports none, so the first refresh after an upgrade deletes
 * nothing.
 */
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
  // A server that lists gateways reports every switched-on Personal one.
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

/**
 * The URL fingerprint `next` reports for an organization's gateway: a
 * string, `null` when it reports no such gateway, or `undefined` when it
 * cannot say (an older server). Without `gatewayId` it is the default's.
 */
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
      // A routed default without its list means the list was dropped as
      // malformed: that says nothing about the other gateways.
      if (!next.personalModelGateways && next.personalModelGateway)
        return undefined;
      // Missing means off or removed; the clear confirms which.
      const route = next.personalModelGateways?.find(
        (candidate) => candidate.gatewayId === gatewayId,
      );
      return route ? gatewayUrlFingerprint(route.baseUrl) : null;
    }
    if (!config.baseUrl) return null;
    // Personal reports only its default, which changes when another gateway
    // becomes the default; only "no gateway left" is a removal to act on.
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

/**
 * Keys this computer should delete when the account moves from `previous` to
 * `next`: for each gateway the account reports as removed or moved, the keys
 * saved for the URL it left. Turning a gateway off keeps its URL, and so its
 * keys. Only an observed move counts, so a key saved for a gateway that is
 * still being set up, before its URL reaches the account, is never deleted.
 */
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
    // A Personal gateway gone from the switched-on list is off or removed;
    // the slot reconciliation confirms which, with every key of it at once.
    if (saved.confirmRemoval && reported === null) continue;
    stale.push({ accountId, ...saved });
  }
  return stale;
}

/**
 * Personal gateways this computer holds keys for that `entry` doesn't list
 * switched on: each is off or removed, which its owner's list decides. Also
 * covers a gateway removed while off, which no account update shows.
 */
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
  // A dropped list says nothing about the other gateways.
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

/** The signed-in owner's Personal gateway list. A failed read throws. */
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

/**
 * What a clear does with an endpoint: `cleared` deletes its keys; `kept` is
 * the owner's list keeping them (a removed gateway that is only switched
 * off, or a moved one back at the URL it left); `settled` keeps them without
 * the list saying anything of the gateway.
 */
type StaleKeyClearOutcome = 'kept' | 'cleared' | 'settled';

/** What the owner's list says of this endpoint's keys; `clear` deletes them. */
function listVerdict(
  list: PersonalGatewayList,
  endpoint: StaleGatewayEndpoint,
): 'kept' | 'settled' | 'clear' {
  // Another Personal organization now: this endpoint is no longer the
  // owner's to judge, so it is settled without deleting anything. The list
  // never confirmed the gateway off, so it isn't remembered as off.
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

/** Clears an endpoint, unless the owner's list keeps or settles it. */
async function clearStaleEndpoint(
  endpoint: StaleGatewayEndpoint,
  readList: (accountId: string) => Promise<PersonalGatewayList>,
): Promise<StaleKeyClearOutcome> {
  if (endpoint.confirmRemoval) {
    const verdict = listVerdict(await readList(endpoint.accountId), endpoint);
    if (verdict !== 'clear') return verdict;
  }
  const { clearModelGatewayCredentialForRemovedGateway } =
    await import('../ipc/settings');
  await clearModelGatewayCredentialForRemovedGateway(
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
  );
  return 'cleared';
}

async function heldPersonalGatewayIds(
  accountId: string,
  organizationId: string,
): Promise<readonly string[]> {
  if (MODEL_GATEWAY_OWNED_CUSTODY) {
    const { listModelGatewayCredentialGatewayIdsInDaemon } =
      await import('../canopy-runtime/electron-daemon-model-gateway-custody-access');
    return (
      await listModelGatewayCredentialGatewayIdsInDaemon({
        accountId,
        organizationId,
      })
    ).gatewayIds;
  }
  const { listModelGatewayCredentialGatewayIds } =
    await import('./model-gateway-credential-store');
  return listModelGatewayCredentialGatewayIds(accountId, organizationId);
}

async function claimLegacyKeys(entry: GatewayEntry | null): Promise<void> {
  if (!entry || !listsGateways(entry)) return;
  if (MODEL_GATEWAY_OWNED_CUSTODY) {
    const accountId = entry.account?.id.trim();
    if (!accountId) return;
    const [
      { claimLegacyModelGatewayCredentialsInDaemon },
      { legacyClaimDefaults },
    ] = await Promise.all([
      import('../canopy-runtime/electron-daemon-model-gateway-custody-access'),
      import('./model-gateway-credential-store'),
    ]);
    // This snapshot's defaults, never the daemon's newer record: a claim for
    // the account before a default change names the earlier default. Fenced
    // to this account. A fingerprint that isn't hex matches no saved key.
    await claimLegacyModelGatewayCredentialsInDaemon({
      expectedAccountId: accountId,
      defaults: legacyClaimDefaults(entry).filter((named) =>
        /^[a-f0-9]{64}$/.test(named.baseUrlFingerprint),
      ),
    });
    return;
  }
  const { claimLegacyModelGatewayCredentials } =
    await import('./model-gateway-credential-store');
  await claimLegacyModelGatewayCredentials(entry);
}

async function initialEntry(): Promise<CanopyCloudAccountEntry | null> {
  if (peekCanopyCloudAccountId() !== undefined) return peekCanopyCloudAccount();
  const read = await readCanopyCloudAccountWithStatus();
  return read.status === 'ok' ? read.entry : null;
}

/**
 * Delete keys for gateways the account stops reporting at their saved URL,
 * whichever device or the web made the change. Compares each account update
 * with the one before it, starting from the stored account: the account cache
 * persists the last configuration it saw, so a change made while the app was
 * closed is seen at the first refresh. A clear that fails is tried again at
 * the next account update or confirmed refresh; the clear itself keeps the key
 * if the gateway has come back to that URL by then.
 */
export function startModelGatewayStaleKeyCleanup(
  options: {
    readonly clear?: (
      endpoint: StaleGatewayEndpoint,
      readList: (accountId: string) => Promise<PersonalGatewayList>,
    ) => Promise<StaleKeyClearOutcome>;
    readonly claim?: (entry: GatewayEntry | null) => Promise<void>;
    /** The owner's Personal gateway list; read at most once per pass. */
    readonly readPersonalGatewayList?: (
      accountId: string,
    ) => Promise<PersonalGatewayList>;
    /** Gateway ids this computer holds keys for under an owner. */
    readonly heldGatewayIds?: (
      accountId: string,
      organizationId: string,
    ) => Promise<readonly string[]>;
    /** Runs after each pass, once its claims and clears have finished. */
    readonly onPassSettled?: () => void;
  } = {},
): () => void {
  const clear = options.clear ?? clearStaleEndpoint;
  const claim = options.claim ?? claimLegacyKeys;
  const readList = options.readPersonalGatewayList ?? readPersonalGatewayList;
  const held = options.heldGatewayIds ?? heldPersonalGatewayIds;
  // Gateways the owner's list showed switched off, keys kept: checked once
  // per launch, and again only after they are switched on (CAN-10012).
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
  const endpointKey = (endpoint: StaleGatewayEndpoint): string =>
    JSON.stringify([
      endpoint.accountId,
      endpoint.organizationId,
      endpoint.baseUrlFingerprint,
      endpoint.gatewayId ?? null,
      endpoint.removedGateway === true,
    ]);
  const attempt = async (
    endpoints: readonly StaleGatewayEndpoint[],
    /** The signed-in account; another account's endpoints are dropped. */
    accountId: string | undefined,
  ): Promise<void> => {
    // One list read serves every endpoint of this pass.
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
        continue;
      }
      try {
        const outcome = await clear(endpoint, readOnce);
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
  };
  const settled = <T>(value: T): T => {
    options.onPassSettled?.();
    return value;
  };
  let latest: Promise<GatewayEntry | null> = initialEntry()
    .then(async (entry) => {
      await claim(entry).catch(() => undefined);
      // A gateway removed while the app was closed, or while it was off.
      await attempt(await reconcile(entry), entry?.account?.id.trim());
      return entry;
    })
    .catch(() => null)
    .then(settled);
  const unsubscribeChanges = subscribeCanopyCloudAccountChanges((next) => {
    latest = latest.then(async (previous) => {
      // Name the default on legacy keys while the earlier account still
      // says which gateway it was, before a new default can take them; then
      // file the keys by the current account, whose default may be new.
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
      if (pending.size === 0) return;
      latest = latest.then(async (previous) => {
        await attempt([...pending.values()], previous?.account?.id.trim());
        return settled(previous);
      });
    },
  );
  return (): void => {
    unsubscribeChanges();
    unsubscribeConfirmations();
  };
}
