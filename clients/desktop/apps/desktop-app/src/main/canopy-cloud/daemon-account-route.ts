import { createHash } from 'node:crypto';
import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
} from '@canopy/core-client';
import {
  cloudAccountRouteIdentity,
  readCloudAccountRecord,
  type CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/record';
import {
  CloudAccountEntryJsonSchema,
  type CanopyJsonValue,
  type CloudAccountCustodyView,
  type CoreCloudAccountProvisionParams,
  type CoreCloudAccountProvisionResult,
} from '@canopy/protocol/canopy-core';
import { routeClientSource } from '../canopy-runtime/electron-daemon-connection';

/*
 * Provisions each connected daemon's own Cloud account record from this
 * app's sign-in (CAN-6997), so one desktop sign-in serves both and nobody
 * signs in to the daemon separately.
 *
 * The app's record stays the app's, written only by the app's store; the
 * daemon's record is written only by the daemon's authority. Provisioning
 * follows the app's changes best-effort and never gates them: an
 * unreachable daemon is brought up to date when it is next observed, and a
 * second daemon is provisioned on its own. Inert until account authority is
 * selected.
 */

export interface DaemonCloudAccountClient {
  readonly signal: AbortSignal;
  /** Optional daemon identity used to bind reconciliation state to one daemon instance. */
  readonly identity?: {
    readonly runtimeId?: string;
    readonly daemonEpoch?: string;
  };
  /** The operations this connection was offered at its handshake. */
  readonly manifest?: {
    has(kind: 'operations', name: string): boolean;
  };
  query(
    name: 'core.integration.cloudAccount.custody.get',
    params: { readonly endpointAuthority?: string },
    options?: CanopyClientInstructionOptions,
  ): Promise<CloudAccountCustodyView>;
  instruction(
    name: 'core.integration.cloudAccount.provision',
    params: CoreCloudAccountProvisionParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreCloudAccountProvisionResult>;
}

export interface DaemonCloudAccountSession {
  readonly signal: AbortSignal;
  readonly client: DaemonCloudAccountClient;
  readonly lease: {
    readonly state: string;
    readonly lease?: { readonly leaseId: string } | null;
    register?(
      key: string,
      issue: (lease: { readonly leaseId: string }) => void,
    ): () => void;
  };
}

/** The app's sign-in as the route sees it: a whole entry, or signed out. */
export type ClientCloudAccountEntry = { readonly apiKey: string } | null;

/** Live custody state reconciled for one daemon instance (CAN-9909). */
export type DaemonCloudAccountCustodyBinding =
  | { readonly kind: 'signed_out' }
  | {
      readonly kind: 'signed_in';
      readonly routeIdentity: string;
      readonly credentialGeneration: number;
    };

export function cloudAccountCredentialDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

/** An entry as it crosses to the daemon: JSON, without the app's loss handoff. */
function provisionedEntry(
  entry: NonNullable<ClientCloudAccountEntry>,
): Record<string, CanopyJsonValue> {
  const json = CloudAccountEntryJsonSchema.parse(
    JSON.parse(JSON.stringify(entry)),
  );
  delete json.organizationAccessLossState;
  return json;
}

/** The daemon custody an intent's first write was sent against. */
interface CustodyFence {
  readonly digest: string | null;
  readonly generation: number;
}

function fenceOf(view: CloudAccountCustodyView): CustodyFence {
  return {
    digest: view.credentialDigest,
    generation: view.credentialGeneration ?? 0,
  };
}

function sameFence(a: CustodyFence, b: CustodyFence): boolean {
  return a.digest === b.digest && a.generation === b.generation;
}

/** Whether a read shows this endpoint's custody at all. */
function readable(
  view: CloudAccountCustodyView,
  endpointAuthority: string,
): boolean {
  return (
    view.state !== 'unavailable' && view.endpointAuthority === endpointAuthority
  );
}

/**
 * Whether a custody read holds this sign-in's credential under the route
 * identity launch admission binds to, expired or not.
 */
function holdsCredential(
  view: CloudAccountCustodyView,
  entry: ClientCloudAccountEntry,
  target: string | null,
): boolean {
  if (entry === null || target === null || view.credentialDigest !== target)
    return false;
  // As the daemon parsed it; the matching digest proves its key is this one.
  const wanted = readCloudAccountRecord(provisionedEntry(entry));
  const held = view.entry
    ? readCloudAccountRecord({ ...view.entry, apiKey: entry.apiKey })
    : null;
  return (
    wanted !== null &&
    held !== null &&
    cloudAccountRouteIdentity(held) === cloudAccountRouteIdentity(wanted)
  );
}

/**
 * Whether a custody read shows the daemon serving this sign-in: signed out,
 * or holding its unexpired credential under the route identity launch
 * admission binds to.
 */
function holdsSignIn(
  view: CloudAccountCustodyView,
  entry: ClientCloudAccountEntry,
  target: string | null,
): boolean {
  if (target === null) return view.credentialDigest === null;
  return (
    view.state === 'active' &&
    !view.sessionExpired &&
    holdsCredential(view, entry, target)
  );
}

/**
 * A local comparison only. Never send the entry or its fingerprint on a
 * helper instruction. Store confirmations and loss handoffs are not policy.
 */
export function connectorReadAccountFingerprint(
  record: CloudAccountRecord | null,
): string {
  if (!record) return 'empty';
  const { entry: fields } = record;
  return createHash('sha256')
    .update(
      JSON.stringify([
        record.apiKey,
        record.authMode,
        record.credentialSource,
        record.serverApiKeyId,
        record.accountId,
        record.personalOrganizationId,
        record.organizationIds,
        record.enforcedSettings,
        record.modelPolicyEnforcementUnavailable,
        record.modelGatewayEnforcementUnavailable,
        fields.personalModelGateway,
        fields.personalModelGateways,
        fields.personalModelGatewayEnforcementUnavailable,
        fields.personalModelGatewayConfig,
        fields.organizationModelGatewayConfigs,
      ]),
    )
    .digest('hex');
}

/** A same-key policy change also needs reconciliation. */
interface Target {
  readonly enforcement: string;
  readonly digest: string | null;
  readonly identity?: string;
}

function sameTarget(a: Target, b: Target): boolean {
  return (
    a.digest === b.digest &&
    a.identity === b.identity &&
    a.enforcement === b.enforcement
  );
}

interface SignIn {
  readonly entry: ClientCloudAccountEntry;
  readonly target: Target;
}

/**
 * What a session's daemon is being brought to, from a sign-in change or an
 * observation, until one of its owners reconciles it. Its first write fixes
 * its fence, which every later owner keeps across follow-ups, gets, leases
 * and clients: once custody moved past it, they only read, so no timeout or
 * retry writes over another client's change. A new session starts its own:
 * without a daemon identity it may be another daemon, which must still be
 * provisioned. Revisit when custody reads carry a daemon identity.
 */
interface Intent {
  readonly target: Target;
  /**
   * An explicit sign-out: until it settles, it sends a fenced clear even to
   * an empty custody, superseding this app's provisions still in transit.
   */
  readonly signOut: boolean;
  fence?: CustodyFence;
  /** Reconciled, including by reading custody past the fence. */
  settled: boolean;
}

interface Held {
  readonly session: DaemonCloudAccountSession;
  client?: DaemonCloudAccountClient;
  /** The latest lease observed; an owner of an earlier one stops. */
  leaseId?: string;
  intent?: Intent;
  queue: Promise<void>;
  owner?: Owner;
  unregister?: () => void;
  unwatch?: () => void;
}

/**
 * The one reconciliation of a session's daemon with the app's sign-in: a
 * fresh observation on a lease and client, or a sign-in change. Only the
 * session's current owner sends a write or records an outcome, and an owner
 * stops once its lease, client or revision is replaced.
 */
interface Owner {
  readonly held: Held;
  readonly kind: 'observation' | 'change';
  readonly revision: number;
  readonly leaseId: string | undefined;
  readonly client: DaemonCloudAccountClient;
  readonly controller: AbortController;
  /** A change's sign-in, known before its owner reads it. */
  readonly changeTarget?: Target;
  signIn?: SignIn;
  intent?: Intent;
  /** Yielding to another writer's change counts as reconciled: it stands. */
  outcome: 'pending' | 'reconciled' | 'unreconciled';
  /** This sign-in's credential if the owner's last custody read served it. */
  heldDigest: string | null | undefined;
  /** Why the owner's last custody read or write could not reconcile. */
  cause?: UnreconciledCause;
  /** The daemon's closed reason for `custody_unavailable`, when it sent one. */
  custodyReason?: CloudAccountCustodyView['unavailableReason'];
}

/**
 * Why a handover ended unreconciled, as main's log names it (CAN-10418). A
 * closed set: the log never carries the entry, the key or an error message.
 */
type UnreconciledCause =
  | 'custody_unavailable'
  | 'endpoint_mismatch'
  | 'contention'
  | 'timed_out'
  | 'failed';

/**
 * A sign-in sent against an empty custody that may still land at its fence.
 * Its client is released when it closes, leaving a marker.
 */
interface LandableWrite {
  client?: DaemonCloudAccountClient;
  readonly endpointAuthority: string;
  readonly generation: number;
  unwatch?: () => void;
}

/** A request ran out of time; one cancelled by its owner or client did not. */
class RequestTimedOut extends Error {}

const REQUEST_TIMEOUT_MS = 10_000;
/** Longest a route waits in `admissionIdentity()` before it gives up. */
export const DAEMON_ACCOUNT_ADMISSION_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
/** Retry same-generation contention only, never a new custody intent. */
const PROVISION_ATTEMPTS = 3;
/** Re-asks after a timeout; the daemon's probe deadline is 15 s plus billing. */
const VERIFICATION_FOLLOW_UPS = 2;

/** Whether this connection was offered the custody read, as the peer's is. */
function offersCustodyRead(client: DaemonCloudAccountClient): boolean {
  try {
    return (
      client.manifest?.has(
        'operations',
        'core.integration.cloudAccount.custody.get',
      ) === true
    );
  } catch {
    return false;
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Feeds a route the app's store commits and session status changes; returns
 * the unsubscribe. Provisioning composes it with the app's store.
 */
export function followAppCloudAccount(
  route: Pick<DaemonCloudAccountRoute, 'committed' | 'rejectionChanged'>,
  app: {
    readonly subscribeCommits: (
      listener: (entry: ClientCloudAccountEntry) => void,
    ) => () => void;
    readonly subscribeSessionStatus: (listener: () => void) => () => void;
    /** The store's loaded entry; signed out also while it holds none. */
    readonly peek: () => ClientCloudAccountEntry;
  },
): () => void {
  const commits = app.subscribeCommits((entry) => route.committed(entry));
  // A signed-out peek, including an unloaded store's, updates nothing.
  const status = app.subscribeSessionStatus(() =>
    route.rejectionChanged(app.peek()),
  );
  return () => {
    commits();
    status();
  };
}

export type DaemonCloudAccountRoute = ReturnType<
  typeof createDaemonCloudAccountRoute
>;

export function createDaemonCloudAccountRoute(options: {
  readonly selected: boolean;
  /** The app's current sign-in; throws when its store is unreadable. */
  readonly current: () => Promise<ClientCloudAccountEntry>;
  /** Known client rejection only; acceptance must come from the daemon's probe. */
  readonly credentialRejected?: (apiKey: string) => boolean;
  readonly endpointAuthority: () => string;
  /** Why a handover did not reach the daemon, once per cause (CAN-10418). */
  readonly warn?: (message: string) => void;
}): {
  observe(session: DaemonCloudAccountSession): void;
  /** The app's sign-in changed: bring every observed daemon up to date. */
  changed(entry: ClientCloudAccountEntry): void;
  /**
   * The app's store committed this entry. A sign-out after any other commit,
   * or a different credential or route identity than the sign-in last
   * followed, is a sign-in change; a capability or metadata save, or a
   * repeated sign-out, provisions nothing, so it cannot undo another
   * client's change to a daemon.
   */
  committed(entry: ClientCloudAccountEntry): void;
  /**
   * The app's known rejection of its credential changed. Updates only the
   * daemons that still hold this sign-in; never writes it back elsewhere.
   */
  rejectionChanged(entry: ClientCloudAccountEntry): void;
  /**
   * Whether a connected daemon holds the credential this app holds now, so
   * launch admission may describe account routes as daemon-served. As of the
   * last custody read: another client's later sign-out shows only after the
   * next observation, and the daemon's own admission still gates launches.
   */
  provisioned(client?: DaemonCloudAccountClient): boolean;
  /**
   * Whether custody reconciliation positively confirmed that this app is
   * signed out and the daemon holds no credential (including empty `inactive`
   * custody on a fresh signed-out profile). When `client` is given, requires
   * positive reconciliation bound to that client or another live client on the
   * same daemon instance (`runtimeId` + `daemonEpoch`). Returns false when
   * signed in, unreconciled, or when either the local store or daemon custody
   * is unreadable.
   */
  signedOutConfirmed(client?: DaemonCloudAccountClient): boolean;
  /**
   * Notifies listeners whenever a daemon session settles custody
   * reconciliation (for example, signed-out confirmation or provisioned
   * account/policy changes). Returns its unsubscribe.
   */
  subscribeReconciled(listener: () => void): () => void;
  /** Waits for pending reconciliation and binds launch intent to this account. */
  admissionIdentity(
    client: DaemonCloudAccountClient,
  ): Promise<string | undefined>;
  /**
   * After `admissionIdentity` answered undefined: whether that was definite
   * (signed out, or this client's reconciled custody does not hold the
   * sign-in) rather than unsettled (no active lease, a reconciliation that
   * failed or is still pending). Reads recorded state only.
   */
  admissionRefused(client: DaemonCloudAccountClient): boolean;
  /**
   * The custody `identity` was admitted on, read fresh from this client's
   * daemon: its credential digest and generation, or undefined unless it
   * holds this app's current sign-in now. Generations only increase, so two
   * equal fences bound every answer the daemon gave between them to this
   * sign-in, including across a sign-out and back (CAN-9909).
   */
  custodyFence(
    client: DaemonCloudAccountClient,
    identity: string,
  ): Promise<string | undefined>;
  /**
   * Reads live custody from an observed session matching `client`'s daemon
   * instance (`runtimeId` + `daemonEpoch`) and returns the bound custody
   * snapshot only when it currently matches `entry` and the route's reconciled
   * target (`signed_out` for positively confirmed empty/inactive custody, or
   * `signed_in` with `routeIdentity` and `credentialGeneration`). Returns
   * undefined on any mismatch, pending transition, wrong daemon, or outage.
   */
  currentCustodyBinding(
    client: DaemonCloudAccountClient,
    entry: ClientCloudAccountEntry,
  ): Promise<DaemonCloudAccountCustodyBinding | undefined>;
  /** Settles queued provisioning; tests and quit. */
  idle(): Promise<void>;
} {
  const sessions = new Map<DaemonCloudAccountSession, Held>();
  const reconciledListeners = new Set<() => void>();
  let wanted: Target | undefined;
  /** The store's latest commit, whether or not it changed the sign-in. */
  let lastCommitted: Target | undefined;
  let revision = 0;
  /** Counts the store's commits, so a read a commit outdated is read again. */
  let commits = 0;
  /**
   * Digests of every sign-in this app sent, on any session. Custody that
   * moved past an intent's fence to one of them, other than the intent's
   * own, is written over again: only this app's own late write from another
   * session, or a client signing in with a key this app left, puts it there.
   */
  const sentDigests = new Set<string>();
  /**
   * This app's sign-in writes sent against an empty custody, on any session,
   * from send (a failed lease can report its end late) until they can no
   * longer land: their reply, or a later generation read through their own
   * client. Without a daemon identity, no other client's read shows a write's
   * daemon moved past its fence, so a closed client's write stays a marker,
   * one per endpoint and generation, for the process's life: at worst an
   * empty clear of a fresh daemon at that fence. Revisit when custody reads
   * carry a daemon identity. Matching the endpoint is sound: the daemon
   * refuses a write for another one.
   */
  const landable = new Set<LandableWrite>();
  /** The cause last logged; any reconciliation clears it, so a recurrence logs. */
  let warnedCause: string | undefined;

  function inTransit<T>(
    client: DaemonCloudAccountClient,
    endpointAuthority: string,
    generation: number,
    sent: Promise<T>,
  ): Promise<T> {
    const write: LandableWrite = { client, endpointAuthority, generation };
    const closed = (): void => {
      write.client = undefined;
      write.unwatch = undefined;
      for (const other of landable)
        if (
          other !== write &&
          other.client === undefined &&
          other.endpointAuthority === endpointAuthority &&
          other.generation === generation
        ) {
          landable.delete(write);
          return;
        }
    };
    landable.add(write);
    // Closures hold the signal only, so they never retain the client.
    const { signal } = client;
    if (signal.aborted) closed();
    else {
      signal.addEventListener('abort', closed, { once: true });
      write.unwatch = (): void => signal.removeEventListener('abort', closed);
    }
    // A rejected write may still have reached the daemon.
    void sent.then(
      () => drop(write),
      () => undefined,
    );
    return sent;
  }

  function drop(write: LandableWrite): void {
    write.unwatch?.();
    landable.delete(write);
  }

  /** Generations only increase, so a later one fences the write for good. */
  function passed(
    client: DaemonCloudAccountClient,
    endpointAuthority: string,
    view: CloudAccountCustodyView,
  ): void {
    if (!readable(view, endpointAuthority)) return;
    const { generation } = fenceOf(view);
    for (const write of landable)
      if (
        write.client === client &&
        write.endpointAuthority === endpointAuthority &&
        generation > write.generation
      )
        drop(write);
  }

  function landableAt(endpointAuthority: string, generation: number): boolean {
    for (const write of landable)
      if (
        write.endpointAuthority === endpointAuthority &&
        write.generation === generation
      )
        return true;
    return false;
  }

  function forget(session: DaemonCloudAccountSession): void {
    const held = sessions.get(session);
    if (!held) return;
    held.unregister?.();
    held.unwatch?.();
    sessions.delete(session);
  }

  function registerRecovery(session: DaemonCloudAccountSession): void {
    const held = sessions.get(session);
    if (!held || session.signal.aborted) return;
    held.unregister?.();
    held.unregister = session.lease.register?.('cloud-account', (lease) =>
      observeSignIn(session, lease.leaseId),
    );
  }

  /**
   * One observation of the app's sign-in per lease and client. Repeated gets
   * and an active lease's registration replay are covered by its owner, so
   * another client's later change stands. A new lease or client is a recovery
   * and observes again; so does the next get after an owner ends unreconciled.
   * Either keeps the fence of an unsettled intent's sent write.
   */
  function observeSignIn(
    session: DaemonCloudAccountSession,
    leaseId: string | undefined,
  ): void {
    const held = sessions.get(session);
    if (!held) return;
    held.leaseId = leaseId;
    const client = trackClient(session);
    const { owner } = held;
    // Nothing to reconcile without a usable client: the next get or the
    // recovered lease's replay observes the one it gets.
    if (
      !client ||
      (owner !== undefined &&
        owner.leaseId === leaseId &&
        owner.client === client &&
        owner.outcome !== 'unreconciled')
    )
      return;
    start(held, 'observation', options.current);
  }

  /**
   * Whether an entry is the sign-in last followed, by the route and by every
   * owner: an observation can read a commit before its notification, which
   * must still reach the daemons reconciled before it. A change compares its
   * own sign-in before reading it; an observation still reading matches,
   * since `reconcile` reads again after any commit during its read.
   */
  function following(entry: ClientCloudAccountEntry): boolean {
    const next = targetOf(entry);
    const same = (target: Target | undefined): boolean =>
      target === undefined || sameTarget(target, next);
    return (
      wanted !== undefined &&
      same(wanted) &&
      [...sessions.values()].every(({ owner }) =>
        same(owner?.signIn?.target ?? owner?.changeTarget),
      )
    );
  }

  function targetOf(entry: ClientCloudAccountEntry): Target {
    const record = entry && readCloudAccountRecord(entry);
    return {
      enforcement: connectorReadAccountFingerprint(record),
      digest: entry?.apiKey.trim()
        ? cloudAccountCredentialDigest(entry.apiKey)
        : null,
      ...(record && { identity: cloudAccountRouteIdentity(record) }),
    };
  }

  /**
   * The observed client a caller's client stands for: a shared route's
   * fenced client matches the connection client it wraps, while its route
   * lives. A closed route handle stands for none.
   */
  function own(
    client: DaemonCloudAccountClient,
  ): DaemonCloudAccountClient | null {
    const source = routeClientSource(client);
    return source !== client && client.signal.aborted ? null : source;
  }

  function usable(
    session: DaemonCloudAccountSession,
  ): DaemonCloudAccountClient | null {
    const state = session.lease.state;
    if (session.signal.aborted || state === 'released' || state === 'failed') {
      forget(session);
      return null;
    }
    if (state !== 'active') return null;
    try {
      // A lease replaces its client in place; its getter can refuse during recovery.
      const client = session.client;
      return client.signal.aborted ? null : client;
    } catch {
      return null;
    }
  }

  function trackClient(
    session: DaemonCloudAccountSession,
  ): DaemonCloudAccountClient | null {
    const client = usable(session);
    const held = sessions.get(session);
    if (!held || !client || held.client === client) return client;
    held.unwatch?.();
    held.client = client;
    const disconnected = (): void => {
      // Retained lease ids do not replay already-issued registrations.
      if (held.client === client && !session.signal.aborted)
        registerRecovery(session);
    };
    // Watch before any queued account read: a disconnect during that read
    // must also rearm reconciliation when recovery retains the lease id.
    client.signal.addEventListener('abort', disconnected, { once: true });
    held.unwatch = (): void =>
      client.signal.removeEventListener('abort', disconnected);
    return client;
  }

  /** Checked before every send and before applying every reply. */
  function alive(owner: Owner): boolean {
    const { held } = owner;
    return (
      sessions.get(held.session) === held &&
      held.owner === owner &&
      owner.revision === revision &&
      held.leaseId === owner.leaseId &&
      !owner.controller.signal.aborted &&
      trackClient(held.session) === owner.client
    );
  }

  function sameDaemonInstance(
    a: DaemonCloudAccountClient,
    b: DaemonCloudAccountClient,
  ): boolean {
    if (a === b) return true;
    const aRuntime = a.identity?.runtimeId;
    const aEpoch = a.identity?.daemonEpoch;
    const bRuntime = b.identity?.runtimeId;
    const bEpoch = b.identity?.daemonEpoch;
    return (
      typeof aRuntime === 'string' &&
      aRuntime.length > 0 &&
      typeof aEpoch === 'string' &&
      aEpoch.length > 0 &&
      aRuntime === bRuntime &&
      aEpoch === bEpoch
    );
  }

  function notifyReconciled(): void {
    for (const listener of Array.from(reconciledListeners)) {
      try {
        listener();
      } catch {
        // A failing listener must not disrupt account custody reconciliation.
      }
    }
  }

  /**
   * The one writer of an owner's state. Only the owner's own reconciliation
   * passes an outcome; a replaced owner records nothing. A reconciled owner
   * settles its intent, including by reading custody past its fence.
   */
  function settle(
    owner: Owner,
    heldDigest: string | null | undefined,
    outcome?: Owner['outcome'],
  ): void {
    const { held, intent } = owner;
    if (held.owner !== owner) return;
    const changedDigest = owner.heldDigest !== heldDigest;
    owner.heldDigest = heldDigest;
    if (outcome) owner.outcome = outcome;
    if (outcome === 'reconciled' && intent && held.intent === intent)
      intent.settled = true;
    if (outcome === 'reconciled' || changedDigest) {
      notifyReconciled();
    }
  }

  /**
   * The session's intent for a sign-in an owner read: its unsettled intent
   * for that same sign-in, with any fence already sent, or a new one. So a
   * recovery after the intent settled re-asserts the app's sign-in over
   * another client's change, as never refusing the user's sign-in requires;
   * revisit if a re-assertion should need a new app sign-in.
   */
  function intentOf(held: Held, target: Target): Intent {
    const { intent } = held;
    if (intent && !intent.settled && sameTarget(intent.target, target))
      return intent;
    held.intent = { target, signOut: false, settled: false };
    return held.intent;
  }

  /** Replaces the session's owner; the previous one stops at its next check. */
  function start(
    held: Held,
    kind: Owner['kind'],
    read: () => Promise<ClientCloudAccountEntry>,
    changeTarget?: Target,
  ): void {
    held.owner?.controller.abort();
    held.owner = undefined;
    const client = trackClient(held.session);
    if (!client || sessions.get(held.session) !== held) return;
    const owner: Owner = {
      held,
      kind,
      revision,
      leaseId: held.leaseId,
      client,
      controller: new AbortController(),
      ...(changeTarget && { changeTarget }),
      outcome: 'pending',
      heldDigest: undefined,
    };
    held.owner = owner;
    held.queue = held.queue.then(() => reconcile(owner, read));
  }

  async function request<T>(
    owner: Owner,
    send: (requestOptions: CanopyClientInstructionOptions) => Promise<T>,
    mutation = false,
  ): Promise<T> {
    const { client } = owner;
    const fenced = AbortSignal.any([owner.controller.signal, client.signal]);
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    // An issued write can commit after local cancellation, so only its
    // session cancels it: the next owner's read queues behind it.
    const signal = AbortSignal.any([
      mutation ? owner.held.session.signal : fenced,
      client.signal,
      deadline,
    ]);
    try {
      return await untilAborted(
        send({
          metadata: {
            deadlineAt: new Date(Date.now() + REQUEST_TIMEOUT_MS).toISOString(),
          },
          signal,
        }),
        signal,
      );
    } catch (error) {
      // The client's own RPC deadline can reject before the local timer.
      if (
        (deadline.aborted ||
          (error instanceof CanopyClientError &&
            error.payload.kind === 'deadline_exceeded')) &&
        !fenced.aborted
      )
        throw new RequestTimedOut();
      throw error;
    }
  }

  async function readCustody(
    owner: Owner,
    endpointAuthority: string,
  ): Promise<CloudAccountCustodyView> {
    const view = await request(owner, (requestOptions) =>
      owner.client.query(
        'core.integration.cloudAccount.custody.get',
        { endpointAuthority },
        requestOptions,
      ),
    );
    passed(owner.client, endpointAuthority, view);
    return view;
  }

  /** Call only right after `alive`: the write is sent in the same turn. */
  async function provision(
    owner: Owner,
    { entry, target }: SignIn,
    endpointAuthority: string,
    fence: CustodyFence,
  ): Promise<CoreCloudAccountProvisionResult> {
    const { client } = owner;
    const provisioned =
      entry !== null && target.digest !== null ? provisionedEntry(entry) : null;
    if (provisioned !== null && target.digest !== null)
      sentDigests.add(target.digest);
    const result = await request(
      owner,
      (requestOptions) => {
        const write = client.instruction(
          'core.integration.cloudAccount.provision',
          {
            endpointAuthority,
            entry: provisioned,
            expectedCredentialDigest: fence.digest,
            expectedCredentialGeneration: fence.generation,
            ...(rejected(entry) ? { credentialRejected: true } : {}),
          },
          requestOptions,
        );
        return provisioned !== null && fence.digest === null
          ? inTransit(client, endpointAuthority, fence.generation, write)
          : write;
      },
      true,
    );
    passed(client, endpointAuthority, result.custody);
    return result;
  }

  function rejected(entry: ClientCloudAccountEntry): boolean {
    return (
      entry !== null && options.credentialRejected?.(entry.apiKey) === true
    );
  }

  /**
   * The sign-in's credential if `view` serves it; never a known-rejected key.
   * `invalid` is the daemon's answer for this entry, which a retry repeats.
   */
  function served(
    view: CloudAccountCustodyView,
    signIn: SignIn,
    status?: CoreCloudAccountProvisionResult['status'],
  ): string | null | undefined {
    return status !== 'invalid' &&
      holdsSignIn(view, signIn.entry, signIn.target.digest) &&
      !rejected(signIn.entry)
      ? signIn.target.digest
      : undefined;
  }

  async function reconcile(
    owner: Owner,
    read: () => Promise<ClientCloudAccountEntry>,
  ): Promise<void> {
    let ending: { readonly heldDigest: string | null | undefined } | undefined;
    let failure: unknown;
    try {
      // A commit during the read may have outdated it, and `following` then
      // counted this owner as matching: read again.
      let entry: ClientCloudAccountEntry;
      let seen: number;
      do {
        seen = commits;
        entry = await untilAborted(read(), owner.controller.signal);
      } while (seen !== commits && alive(owner));
      if (alive(owner)) {
        const signIn: SignIn = { entry, target: targetOf(entry) };
        owner.signIn = signIn;
        if (owner.kind === 'observation') wanted = signIn.target;
        const intent = intentOf(owner.held, signIn.target);
        owner.intent = intent;
        ending = await provisionSignIn(owner, signIn, intent);
      }
    } catch (error) {
      // Not served, not reachable or refused: the app's own sign-in is
      // unaffected, and the next get tries again.
      failure = error;
    }
    settle(owner, ending?.heldDigest, ending ? 'reconciled' : 'unreconciled');
    report(owner, ending !== undefined, failure);
  }

  /**
   * Logs why the current owner's handover did not reach the daemon, once per
   * cause until one reconciles: the next gets retry it silently. A replaced or
   * aborted owner logs nothing; its successor reports for itself.
   */
  function report(owner: Owner, reconciled: boolean, failure: unknown): void {
    if (owner.held.owner !== owner) return;
    if (reconciled) {
      warnedCause = undefined;
      return;
    }
    if (!alive(owner)) return;
    // Only the proven peer's session is offered the custody operations; any
    // other session's client refuses before a request. That says nothing
    // about custody, and taking over `warnedCause` would alternate it with
    // the peer's real cause on every pass. The peer check warns for itself.
    // A refusal on a session that was offered custody still logs.
    if (
      failure instanceof CanopyClientError &&
      failure.payload.kind === 'capability_unavailable' &&
      !offersCustodyRead(owner.client)
    )
      return;
    const cause =
      owner.cause ??
      (failure instanceof RequestTimedOut ? 'timed_out' : 'failed');
    const detail =
      cause === 'failed'
        ? `: ${failure instanceof CanopyClientError ? failure.payload.kind : failure instanceof Error ? failure.name : typeof failure}`
        : cause === 'custody_unavailable' && owner.custodyReason
          ? `: ${owner.custodyReason}`
          : '';
    const named = `${cause}${detail}`;
    if (named === warnedCause) return;
    warnedCause = named;
    options.warn?.(
      `[cloud-account] this sign-in did not reach the daemon (${named}); the next connection retries`,
    );
  }

  /** Records why `view` cannot be reconciled; false when it can be read. */
  function unreadable(
    owner: Owner,
    view: CloudAccountCustodyView,
    endpointAuthority: string,
  ): boolean {
    if (readable(view, endpointAuthority)) return false;
    owner.cause =
      view.state === 'unavailable'
        ? 'custody_unavailable'
        : 'endpoint_mismatch';
    owner.custodyReason = view.unavailableReason;
    return true;
  }

  /**
   * Writes only against the intent's fence: the custody its first write was
   * sent against, kept by contention retries, timeout follow-ups and every
   * later owner of the intent. Until a write is sent, each read may set it,
   * so a follow-up after a timed-out read writes against what it reads, as
   * a slow read would have. Resolves unreconciled as `undefined`.
   */
  async function provisionSignIn(
    owner: Owner,
    signIn: SignIn,
    intent: Intent,
  ): Promise<{ readonly heldDigest: string | null | undefined } | undefined> {
    const endpointAuthority = options.endpointAuthority();
    let followUps = VERIFICATION_FOLLOW_UPS;
    let attempts = 0;
    let view: CloudAccountCustodyView | undefined;
    for (;;) {
      try {
        view ??= await readCustody(owner, endpointAuthority);
        if (!alive(owner) || unreadable(owner, view, endpointAuthority))
          return undefined;
        // Nothing to clear on a daemon that holds no credential, unless this
        // is an unsettled explicit sign-out or a sign-in this app sent is in
        // transit at its custody's fence: that clear supersedes it. Any other
        // clear advances the generation under another client's newer sign-in.
        if (
          !(intent.signOut && !intent.settled) &&
          signIn.target.digest === null &&
          view.credentialDigest === null &&
          !landableAt(endpointAuthority, fenceOf(view).generation)
        )
          return { heldDigest: null };
        let fence = intent.fence ?? fenceOf(view);
        // Custody moved past the intent's fence, by its own landed write or
        // another writer's clear or replacement. Never write again: only
        // record whether the daemon now holds this sign-in, without waiting
        // for its probe (which alone qualifies managed admission). Except
        // over a replaced sign-in this app sent itself, as one landing late
        // from another of its sessions: those share no queue, so the intent
        // re-fences at that custody and writes again.
        if (!sameFence(fenceOf(view), fence)) {
          if (
            view.credentialDigest === null ||
            view.credentialDigest === signIn.target.digest ||
            !sentDigests.has(view.credentialDigest)
          )
            return { heldDigest: served(view, signIn) };
          fence = fenceOf(view);
        }
        if (attempts === PROVISION_ATTEMPTS) {
          owner.cause = 'contention';
          return undefined;
        }
        attempts += 1;
        intent.fence = fence;
        const result = await provision(owner, signIn, endpointAuthority, fence);
        view = result.custody;
        // A reply whose custody could not be read reconciled nothing,
        // whatever its status.
        if (!alive(owner) || unreadable(owner, view, endpointAuthority))
          return undefined;
        // The status is this write's; the custody is read after the daemon's
        // verification, so another client may have replaced it with the same
        // key under another account meanwhile. `superseded` rechecks the
        // returned custody against the fence.
        if (result.status !== 'superseded')
          return { heldDigest: served(view, signIn, result.status) };
      } catch (error) {
        // A timed-out write can still land, and the daemon's shared
        // verification outlives the request: re-read under the same fence so
        // later launches see the result, never beyond the owner's life.
        if (
          !(error instanceof RequestTimedOut) ||
          followUps === 0 ||
          !alive(owner)
        )
          throw error;
        followUps -= 1;
        view = undefined;
      }
    }
  }

  /**
   * Brings a daemon that still holds the owner's sign-in up to date with the
   * app's known rejection, after the owner settles. Never writes the sign-in
   * back elsewhere, and leaves the owner's outcome alone.
   */
  async function amendRejection(owner: Owner): Promise<void> {
    const { signIn } = owner;
    try {
      const endpointAuthority = options.endpointAuthority();
      if (!signIn || !alive(owner)) return;
      const view = await readCustody(owner, endpointAuthority);
      if (!alive(owner) || !readable(view, endpointAuthority)) return;
      // A daemon whose session state already matches, as after the owner's
      // own write carried this rejection, needs no second write.
      if (
        !holdsCredential(view, signIn.entry, signIn.target.digest) ||
        view.sessionExpired === rejected(signIn.entry)
      ) {
        settle(owner, served(view, signIn));
        return;
      }
      const result = await provision(
        owner,
        signIn,
        endpointAuthority,
        fenceOf(view),
      );
      if (alive(owner) && readable(result.custody, endpointAuthority))
        settle(owner, served(result.custody, signIn, result.status));
    } catch {
      // The owner's outcome stands; the next recovery reconciles again.
    }
  }

  function changed(entry: ClientCloudAccountEntry): void {
    if (!options.selected) return;
    revision += 1;
    const target = targetOf(entry);
    wanted = target;
    lastCommitted = target;
    for (const held of sessions.values()) {
      // Installed even without a usable client, so a recovery fences it.
      held.intent = { target, signOut: target.digest === null, settled: false };
      start(held, 'change', () => Promise.resolve(entry), target);
    }
  }

  return {
    observe(session): void {
      if (!options.selected || session.signal.aborted) return;
      // A get of a lease and client not yet observed reconciles the daemon
      // with the app's sign-in as it is now, before registration replays it.
      const first = !sessions.has(session);
      if (first) sessions.set(session, { session, queue: Promise.resolve() });
      observeSignIn(session, session.lease.lease?.leaseId);
      if (first) {
        // Lease recovery need not be followed by another get()/observation.
        // Re-read the committed client record, including a missed sign-out.
        registerRecovery(session);
        session.signal.addEventListener('abort', () => forget(session), {
          once: true,
        });
      }
    },
    changed,
    committed(entry): void {
      commits += 1;
      const previous = lastCommitted;
      lastCommitted = targetOf(entry);
      // A store sign-out is a command even while a read already showed it
      // signed out, unless the store's previous commit was one too: a
      // repeated clear would advance custody under another client's sign-in.
      // Deduped against commits only, since an observation can read a
      // sign-in before its commit arrives. Before the first commit the
      // store's state is unknown, so a sign-out is a command: it also fences
      // a previous process's write still in transit.
      if (entry === null ? previous?.digest !== null : !following(entry))
        changed(entry);
    },
    rejectionChanged(entry): void {
      if (!options.selected || entry === null || !following(entry)) return;
      // Queued behind each session's owner, never replacing it.
      for (const held of sessions.values()) {
        const { owner } = held;
        if (owner) held.queue = held.queue.then(() => amendRejection(owner));
      }
    },
    provisioned(given): boolean {
      if (!options.selected || !wanted || wanted.digest === null) return false;
      const client = given && own(given);
      if (client === null) return false;
      for (const { session, owner } of sessions.values())
        if (
          owner !== undefined &&
          usable(session) === owner.client &&
          (client === undefined || owner.client === client) &&
          owner.heldDigest === wanted.digest
        )
          return true;
      return false;
    },
    signedOutConfirmed(given): boolean {
      if (!options.selected || !wanted || wanted.digest !== null) return false;
      const client = given && own(given);
      if (client === null) return false;
      for (const { session, owner } of sessions.values())
        if (
          owner !== undefined &&
          owner.outcome === 'reconciled' &&
          usable(session) === owner.client &&
          (client === undefined || sameDaemonInstance(owner.client, client)) &&
          owner.heldDigest === null
        )
          return true;
      return false;
    },
    subscribeReconciled(listener): () => void {
      reconciledListeners.add(listener);
      return (): void => {
        reconciledListeners.delete(listener);
      };
    },
    async admissionIdentity(given): Promise<string | undefined> {
      if (!options.selected || wanted?.digest === null) return undefined;
      const client = own(given);
      if (!client) return undefined;
      // One launch budget, not one per queued observation or account change.
      const signal = AbortSignal.any([
        given.signal,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ]);
      for (const [session, held] of sessions) {
        if (usable(session) !== client) continue;
        // Account changes can enqueue again while verification is pending.
        let pending: Promise<void>;
        do {
          pending = held.queue;
          try {
            await untilAborted(pending, signal);
          } catch {
            return undefined;
          }
        } while (pending !== held.queue);
        const heldDigest = held.owner?.heldDigest;
        if (
          usable(session) === client &&
          held.owner?.client === client &&
          heldDigest !== undefined &&
          heldDigest !== null &&
          heldDigest === wanted?.digest
        )
          return wanted.identity;
      }
      return undefined;
    },
    admissionRefused(given): boolean {
      if (!options.selected || wanted?.digest === null) return true;
      const client = own(given);
      if (!client) return false;
      // Not usable(): that forgets an ended session, and this only reads.
      for (const { session, owner } of sessions.values()) {
        if (owner?.client !== client) continue;
        let current: DaemonCloudAccountClient;
        try {
          current = session.client;
        } catch {
          return false;
        }
        return (
          current === client &&
          !session.signal.aborted &&
          !client.signal.aborted &&
          session.lease.state === 'active' &&
          owner.outcome === 'reconciled' &&
          owner.heldDigest !== wanted?.digest
        );
      }
      return false;
    },
    async custodyFence(given, identity): Promise<string | undefined> {
      const bound = (): boolean =>
        options.selected &&
        typeof wanted?.digest === 'string' &&
        wanted.identity === identity;
      const client = own(given);
      if (!bound() || !client) return undefined;
      const endpointAuthority = options.endpointAuthority();
      for (const [session, held] of sessions) {
        const owner = held.owner;
        if (usable(session) !== client || owner?.client !== client) continue;
        const view = await readCustody(owner, endpointAuthority).catch(
          () => undefined,
        );
        return view &&
          readable(view, endpointAuthority) &&
          view.state === 'active' &&
          bound() &&
          view.credentialDigest === wanted?.digest
          ? JSON.stringify([identity, fenceOf(view)])
          : undefined;
      }
      return undefined;
    },
    async currentCustodyBinding(
      given,
      entry,
    ): Promise<DaemonCloudAccountCustodyBinding | undefined> {
      if (!options.selected || !wanted) return undefined;
      const expectedTarget = targetOf(entry);
      if (!sameTarget(wanted, expectedTarget) || rejected(entry))
        return undefined;
      const client = own(given);
      if (!client) return undefined;
      const endpointAuthority = options.endpointAuthority();
      for (const [session, held] of sessions) {
        const owner = held.owner;
        if (
          owner === undefined ||
          usable(session) !== owner.client ||
          !sameDaemonInstance(owner.client, client)
        )
          continue;
        if (
          expectedTarget.digest === null &&
          (owner.outcome !== 'reconciled' || owner.heldDigest !== null)
        )
          continue;
        const view = await readCustody(owner, endpointAuthority).catch(
          () => undefined,
        );
        if (
          !view ||
          !readable(view, endpointAuthority) ||
          usable(session) !== owner.client ||
          !wanted ||
          rejected(entry) ||
          !sameTarget(wanted, expectedTarget)
        )
          return undefined;
        if (expectedTarget.digest === null) {
          if (
            owner.outcome !== 'reconciled' ||
            owner.heldDigest !== null ||
            view.credentialDigest !== null ||
            landableAt(endpointAuthority, fenceOf(view).generation)
          )
            return undefined;
          return { kind: 'signed_out' };
        }
        if (
          typeof expectedTarget.identity !== 'string' ||
          expectedTarget.identity.length === 0 ||
          !holdsSignIn(view, entry, expectedTarget.digest) ||
          typeof view.credentialGeneration !== 'number' ||
          !Number.isInteger(view.credentialGeneration) ||
          view.credentialGeneration < 1
        )
          return undefined;
        return {
          kind: 'signed_in',
          routeIdentity: expectedTarget.identity,
          credentialGeneration: view.credentialGeneration,
        };
      }
      return undefined;
    },
    idle: async (): Promise<void> => {
      // Owners and rejection amendments extend a queue while it settles.
      await Promise.all(
        [...sessions.values()].map(async (held) => {
          let pending: Promise<void>;
          do {
            pending = held.queue;
            await pending;
          } while (pending !== held.queue);
        }),
      );
    },
  };
}

/**
 * CAN-6997: the daemon serves its Cloud account operations only to the
 * launching desktop's proven peer. A reopened desktop first attaches to the
 * daemon that outlived it without that proof. On the first such session, main
 * takes the daemon over (owner handover, CAN-6986) and opens one session of
 * its own for custody, under its own connection key and owner, so the account
 * route observes a session that carries the proof. The feature session that
 * triggered it is left to its owner: nothing here closes it. Without this, a
 * sign-out or an account switch in the reopened app never reached the daemon.
 *
 * Each session is judged once (the connection service re-announces cached
 * sessions on every get), the takeover runs once per process unless its open
 * failed, and each warning is logged once.
 */

const PEER_PROBE_OPERATION = 'core.integration.cloudAccount.provision';

export interface CloudAccountPeerSession {
  readonly client: {
    readonly manifest?: {
      has(kind: 'operations', name: string): boolean;
    };
    /** The daemon instance the client reached (its handshake's epoch). */
    readonly identity?: { readonly daemonEpoch?: string };
  };
}

export interface CloudAccountCustodySession extends CloudAccountPeerSession {
  /** Aborts when the session ends for good (not on an in-place lease swap). */
  readonly signal: AbortSignal;
}

export interface CloudAccountPeerDeps {
  /**
   * Takes the running daemon over if this app did not spawn it (CAN-6986).
   * `refused` is a definitive answer (not this app's daemon, another owner
   * still running past the takeover budget); a transient failure throws.
   * `fresh` asks for a new attach instead of a failed setup the owner
   * connection still reuses, which may be another daemon's answer.
   */
  claimOwnership(options?: {
    readonly fresh?: boolean;
  }): Promise<'claimed' | 'refused'>;
  /** This process spawned the running daemon or took it over. */
  isLaunchingPeer(): boolean;
  /**
   * Opens main's own custody session under `owner`; its observation
   * reconciles custody. Each open passes a new owner, so the connection
   * service drops a session cached for the previous one and handshakes
   * again: a session that reconnected to a replacement daemon before this
   * app took it over keeps the ordinary-peer manifest it got then.
   */
  openCustodySession(owner: AbortSignal): Promise<CloudAccountCustodySession>;
  /** The custody session owner's lifetime: retries stop when it ends. */
  readonly signal: AbortSignal;
  /** Backoff between attempts; injectable for tests. */
  readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  warn(message: string, error?: unknown): void;
}

export type CloudAccountPeerOutcome =
  /** The session already reaches the account operations. */
  | 'peer'
  /** Main's own custody session is open and offers the custody operations. */
  | 'custody_open'
  /** A definitive refusal: this app is not the daemon's launching desktop. */
  | 'not_peer'
  /** The custody session could not be made ready; a later session retries. */
  | 'unavailable'
  /** The session is closed or recovering; its replacement is observed anew. */
  | 'closed';

/** Bounded: 4 attempts, 1 s, 2 s and 4 s apart. */
export const CLOUD_ACCOUNT_CUSTODY_OPEN_BACKOFF_MS: readonly number[] = [
  1_000, 2_000, 4_000,
];

type CustodyState = 'idle' | 'opening' | 'open';

let custody: CustodyState = 'idle';
/** The custody session `open` was adopted for; revalidated on every use. */
let custodySession: CloudAccountCustodySession | undefined;
/** The owner of the latest custody open; aborted when a newer one starts. */
let custodyOwner: AbortController | undefined;
/**
 * The daemon instance whose takeover was definitively refused ('' when its
 * epoch is unknown). Only that daemon is answered not_peer without a claim;
 * a replacement another launcher started is claimed anew.
 */
let refusedDaemon: string | undefined;
/** The last refused daemon that was warned about: one entry, not a history. */
let warnedRefusal: string | undefined;
/** The daemon the pending round was started for (undefined: re-arm). */
let openingDaemon: string | undefined;
/** Bumped per round; a stale round never writes the shared state. */
let roundSeq = 0;
let opening: Promise<CloudAccountPeerOutcome> | undefined;
let judged = new WeakMap<object, CloudAccountPeerOutcome>();
let warned = new Set<string>();

function warnOnce(
  deps: CloudAccountPeerDeps,
  key: string,
  message: string,
  error?: unknown,
): void {
  if (warned.has(key)) return;
  warned.add(key);
  deps.warn(message, error);
}

function defaultDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The daemon instance a session reached, '' when it names none. */
function daemonOf(session: CloudAccountPeerSession): string {
  try {
    return session.client.identity?.daemonEpoch ?? '';
  } catch {
    return '';
  }
}

function offersCustody(session: CloudAccountPeerSession): boolean | null {
  try {
    return (
      session.client.manifest?.has('operations', PEER_PROBE_OPERATION) === true
    );
  } catch {
    return null;
  }
}

/** Never rejects: a session observer's failure must stay contained. */
export async function ensureCloudAccountPeerSession(
  session: CloudAccountPeerSession,
  deps: CloudAccountPeerDeps,
): Promise<CloudAccountPeerOutcome> {
  // Judged per client: a lease that reconnects in place, possibly to a
  // daemon another launcher started, has a new client and is judged anew.
  let client: object;
  try {
    client = session.client;
  } catch {
    return 'closed';
  }
  const seen = judged.get(client);
  if (seen !== undefined) return seen;
  const peer = offersCustody(session);
  // Not cached: the recovered session is judged when it is announced again.
  if (peer === null) return 'closed';
  const daemon = daemonOf(session);
  const outcome = peer ? 'peer' : await custodyFor(deps, daemon);
  // Only what cannot change for this session is remembered: whether it is the
  // proven peer itself, or a definitive refusal by this client's own daemon.
  // Custody readiness is read live on every announcement, so a lost custody
  // session or an exhausted recovery is never answered from a stale
  // `custody_open`.
  if (
    outcome === 'peer' ||
    (outcome === 'not_peer' && refusedDaemon === daemon)
  )
    judged.set(client, outcome);
  return outcome;
}

/**
 * An adopted custody session survives an in-place lease swap, which is also
 * how a daemon replaced by a different launcher looks from here. It still
 * holds custody only while this process is the running daemon's launching
 * peer and the session is still offered the custody operations.
 */
function custodyStillHeld(
  deps: CloudAccountPeerDeps,
): 'held' | 'unreadable' | 'lost' {
  const session = custodySession;
  if (!session || session.signal.aborted) return 'lost';
  let launching = false;
  try {
    launching = deps.isLaunchingPeer();
  } catch {
    launching = false;
  }
  if (!launching) return 'lost';
  // Unreadable while its lease is replaced: that may be this daemon's lease
  // swap or a replacement the launcher record cannot tell apart, so it is
  // neither held nor lost until the manifest is readable again.
  const offered = offersCustody(session);
  return offered === null ? 'unreadable' : offered ? 'held' : 'lost';
}

/**
 * The production claim over the shared owner connection (CAN-6986
 * takeover): `fresh` probes again past a failed setup the connection still
 * reuses; only a definitive owner refusal answers `refused`, anything else
 * throws and stays retryable.
 */
export function createCloudAccountOwnerClaim(owner: {
  getOwnerSession(options?: { readonly reprobe?: boolean }): Promise<unknown>;
  isRefusedForGood(error: unknown): boolean | Promise<boolean>;
}): CloudAccountPeerDeps['claimOwnership'] {
  return async (options) => {
    try {
      await owner.getOwnerSession(
        options?.fresh === true ? { reprobe: true } : undefined,
      );
      return 'claimed';
    } catch (error) {
      if (await owner.isRefusedForGood(error)) return 'refused';
      throw error;
    }
  };
}

/** A new owner for the next custody open; the previous one is let go. */
function nextCustodyOwner(deps: CloudAccountPeerDeps): AbortSignal {
  custodyOwner?.abort();
  custodyOwner = new AbortController();
  return AbortSignal.any([deps.signal, custodyOwner.signal]);
}

function custodyFor(
  deps: CloudAccountPeerDeps,
  /** The announced session's daemon; absent when custody re-arms itself. */
  daemon?: string,
): Promise<CloudAccountPeerOutcome> {
  if (custody === 'open') {
    const held = custodyStillHeld(deps);
    if (held === 'held') return Promise.resolve('custody_open');
    if (held === 'unreadable') return Promise.resolve('closed');
    // Replaced underneath: take the new daemon over and adopt anew. The
    // round that adopted the old session is over, even if its promise has
    // not finished settling.
    custody = 'idle';
    custodySession = undefined;
    opening = undefined;
    openingDaemon = undefined;
  }
  // Only a definitive refusal is cached, and only for the daemon that gave
  // it: that daemon is not re-claimed per session or reconnect.
  if (
    refusedDaemon !== undefined &&
    (daemon === undefined || daemon === refusedDaemon)
  )
    return Promise.resolve('not_peer');
  if (opening) {
    if (
      daemon === undefined ||
      openingDaemon === undefined ||
      daemon === openingDaemon
    )
      return opening;
    // A round for another daemon: its answer is not this daemon's. Once it
    // settles, this daemon is judged on its own.
    const pending = opening;
    return pending.then(
      () => custodyFor(deps, daemon),
      () => custodyFor(deps, daemon),
    );
  }
  custody = 'opening';
  openingDaemon = daemon;
  const seq = ++roundSeq;
  // A finished round never clears a newer one's promise.
  const round: Promise<CloudAccountPeerOutcome> = takeOver(
    deps,
    daemon,
    () => seq === roundSeq,
  ).finally(() => {
    if (opening === round) {
      opening = undefined;
      openingDaemon = undefined;
    }
  });
  opening = round;
  return round;
}

async function takeOver(
  deps: CloudAccountPeerDeps,
  daemon: string | undefined,
  /** False once a newer round started: this one only answers its callers. */
  current: () => boolean,
): Promise<CloudAccountPeerOutcome> {
  const delay = deps.delay ?? defaultDelay;
  let failure: unknown;
  let refusals = 0;
  for (
    let attempt = 0;
    attempt <= CLOUD_ACCOUNT_CUSTODY_OPEN_BACKOFF_MS.length;
    attempt++
  ) {
    if (deps.signal.aborted) break;
    let claim: 'claimed' | 'refused' | 'transient';
    try {
      // Always a fresh attach: the owner connection is shared with other
      // callers, and a failed setup it still reuses may be another
      // daemon's answer.
      claim = await deps.claimOwnership({ fresh: true });
    } catch (error) {
      claim = 'transient';
      failure = error;
    }
    let launching = false;
    try {
      launching = deps.isLaunchingPeer();
    } catch {
      launching = false;
    }
    // A definitive refusal holds even when the launcher record still names
    // this app: it may remember spawning a daemon another launcher replaced.
    if (claim === 'refused') {
      // A fresh claim still joins an attach another caller has pending,
      // possibly to the replaced daemon. Once that settled, a second fresh
      // claim reaches the daemon running now: only its refusal is kept.
      if (++refusals < 2) {
        attempt--;
        continue;
      }
      if (!current()) return 'not_peer';
      custody = 'idle';
      refusedDaemon = daemon ?? '';
      if (warnedRefusal !== refusedDaemon) {
        warnedRefusal = refusedDaemon;
        deps.warn(
          '[cloud-account] this app is not the daemon’s launching desktop; its account is not updated from this sign-in',
        );
      }
      return 'not_peer';
    }
    if (launching) {
      try {
        const session = await deps.openCustodySession(nextCustodyOwner(deps));
        // Ready only once the custody operations are offered to it.
        if (offersCustody(session) === true && !session.signal.aborted) {
          custody = 'open';
          custodySession = session;
          refusedDaemon = undefined;
          watchCustodySession(session, deps);
          return 'custody_open';
        }
        failure = new Error(
          'The custody session offers no account operations.',
        );
      } catch (error) {
        failure = error;
      }
    }
    const wait = CLOUD_ACCOUNT_CUSTODY_OPEN_BACKOFF_MS[attempt];
    if (wait === undefined) break;
    await delay(wait, deps.signal);
  }
  // Bounded: a later session, or a lost custody session, starts a new round.
  if (!current()) return 'unavailable';
  custody = 'idle';
  warnOnce(
    deps,
    'open',
    '[cloud-account] opening the custody session as the proven peer failed',
    failure,
  );
  return 'unavailable';
}

/** A custody session that ends for good clears readiness and re-arms recovery. */
function watchCustodySession(
  session: CloudAccountCustodySession,
  deps: CloudAccountPeerDeps,
): void {
  session.signal.addEventListener(
    'abort',
    () => {
      // Only the session in use: one already replaced has nothing to clear.
      if (custody !== 'open' || custodySession !== session) return;
      custody = 'idle';
      custodySession = undefined;
      if (!deps.signal.aborted) void custodyFor(deps);
    },
    { once: true },
  );
}

/** Tests only: the per-process state. */
export function resetCloudAccountPeerReattachForTests(): void {
  custody = 'idle';
  custodySession = undefined;
  custodyOwner = undefined;
  refusedDaemon = undefined;
  warnedRefusal = undefined;
  openingDaemon = undefined;
  roundSeq = 0;
  opening = undefined;
  judged = new WeakMap();
  warned = new Set();
}
