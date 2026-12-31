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
import {
  CLOUD_ACCOUNT_REGISTRATION,
  routeClientSource,
} from '../canopy-runtime/electron-daemon-connection';

export interface DaemonCloudAccountClient {
  readonly signal: AbortSignal;
  readonly identity?: {
    readonly runtimeId?: string;
    readonly daemonEpoch?: string;
  };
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

export type ClientCloudAccountEntry = { readonly apiKey: string } | null;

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

function provisionedEntry(
  entry: NonNullable<ClientCloudAccountEntry>,
): Record<string, CanopyJsonValue> {
  const json = CloudAccountEntryJsonSchema.parse(
    JSON.parse(JSON.stringify(entry)),
  );
  delete json.organizationAccessLossState;
  return json;
}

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

function readable(
  view: CloudAccountCustodyView,
  endpointAuthority: string,
): boolean {
  return (
    view.state !== 'unavailable' && view.endpointAuthority === endpointAuthority
  );
}

function holdsCredential(
  view: CloudAccountCustodyView,
  entry: ClientCloudAccountEntry,
  target: string | null,
): boolean {
  if (entry === null || target === null || view.credentialDigest !== target)
    return false;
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

interface Intent {
  readonly target: Target;
  readonly signOut: boolean;
  fence?: CustodyFence;
  settled: boolean;
}

interface Held {
  readonly session: DaemonCloudAccountSession;
  client?: DaemonCloudAccountClient;
  leaseId?: string;
  intent?: Intent;
  queue: Promise<void>;
  owner?: Owner;
  unregister?: () => void;
  unwatch?: () => void;
}

interface Owner {
  readonly held: Held;
  readonly kind: 'observation' | 'change';
  readonly revision: number;
  readonly leaseId: string | undefined;
  readonly client: DaemonCloudAccountClient;
  readonly controller: AbortController;
  readonly changeTarget?: Target;
  signIn?: SignIn;
  intent?: Intent;
  outcome: 'pending' | 'reconciled' | 'unreconciled';
  heldDigest: string | null | undefined;
  cause?: UnreconciledCause;
  custodyReason?: CloudAccountCustodyView['unavailableReason'];
}

type UnreconciledCause =
  | 'custody_unavailable'
  | 'endpoint_mismatch'
  | 'contention'
  | 'timed_out'
  | 'failed';

interface LandableWrite {
  client?: DaemonCloudAccountClient;
  readonly endpointAuthority: string;
  readonly generation: number;
  unwatch?: () => void;
}

class RequestTimedOut extends Error {}

const REQUEST_TIMEOUT_MS = 10_000;
export const DAEMON_ACCOUNT_ADMISSION_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
const PROVISION_ATTEMPTS = 3;
const VERIFICATION_FOLLOW_UPS = 2;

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

export function followAppCloudAccount(
  route: Pick<DaemonCloudAccountRoute, 'committed' | 'rejectionChanged'>,
  app: {
    readonly subscribeCommits: (
      listener: (entry: ClientCloudAccountEntry) => void,
    ) => () => void;
    readonly subscribeSessionStatus: (listener: () => void) => () => void;
    readonly peek: () => ClientCloudAccountEntry;
  },
): () => void {
  const commits = app.subscribeCommits((entry) => route.committed(entry));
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
  readonly current: () => Promise<ClientCloudAccountEntry>;
  readonly credentialRejected?: (apiKey: string) => boolean;
  readonly endpointAuthority: () => string;
  readonly warn?: (message: string) => void;
}): {
  observe(session: DaemonCloudAccountSession): void;
  changed(entry: ClientCloudAccountEntry): void;
  committed(entry: ClientCloudAccountEntry): void;
  rejectionChanged(entry: ClientCloudAccountEntry): void;
  provisioned(client?: DaemonCloudAccountClient): boolean;
  signedOutConfirmed(client?: DaemonCloudAccountClient): boolean;
  subscribeReconciled(listener: () => void): () => void;
  admissionIdentity(
    client: DaemonCloudAccountClient,
  ): Promise<string | undefined>;
  admissionRefused(client: DaemonCloudAccountClient): boolean;
  custodyFence(
    client: DaemonCloudAccountClient,
    identity: string,
  ): Promise<string | undefined>;
  currentCustodyBinding(
    client: DaemonCloudAccountClient,
    entry: ClientCloudAccountEntry,
  ): Promise<DaemonCloudAccountCustodyBinding | undefined>;
  idle(): Promise<void>;
} {
  const sessions = new Map<DaemonCloudAccountSession, Held>();
  const reconciledListeners = new Set<() => void>();
  let wanted: Target | undefined;
  let lastCommitted: Target | undefined;
  let revision = 0;
  let commits = 0;
  const sentDigests = new Set<string>();
  const landable = new Set<LandableWrite>();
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
    const { signal } = client;
    if (signal.aborted) closed();
    else {
      signal.addEventListener('abort', closed, { once: true });
      write.unwatch = (): void => signal.removeEventListener('abort', closed);
    }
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
    held.unregister = session.lease.register?.(
      CLOUD_ACCOUNT_REGISTRATION,
      (lease) => observeSignIn(session, lease.leaseId),
    );
  }

  function observeSignIn(
    session: DaemonCloudAccountSession,
    leaseId: string | undefined,
  ): void {
    const held = sessions.get(session);
    if (!held) return;
    held.leaseId = leaseId;
    const client = trackClient(session);
    const { owner } = held;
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
      if (held.client === client && !session.signal.aborted)
        registerRecovery(session);
    };
    client.signal.addEventListener('abort', disconnected, { once: true });
    held.unwatch = (): void =>
      client.signal.removeEventListener('abort', disconnected);
    return client;
  }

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
      } catch {}
    }
  }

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

  function intentOf(held: Held, target: Target): Intent {
    const { intent } = held;
    if (intent && !intent.settled && sameTarget(intent.target, target))
      return intent;
    held.intent = { target, signOut: false, settled: false };
    return held.intent;
  }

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
      failure = error;
    }
    settle(owner, ending?.heldDigest, ending ? 'reconciled' : 'unreconciled');
    report(owner, ending !== undefined, failure);
  }

  function report(owner: Owner, reconciled: boolean, failure: unknown): void {
    if (owner.held.owner !== owner) return;
    if (reconciled) {
      warnedCause = undefined;
      return;
    }
    if (!alive(owner)) return;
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
        if (
          !(intent.signOut && !intent.settled) &&
          signIn.target.digest === null &&
          view.credentialDigest === null &&
          !landableAt(endpointAuthority, fenceOf(view).generation)
        )
          return { heldDigest: null };
        let fence = intent.fence ?? fenceOf(view);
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
        if (!alive(owner) || unreadable(owner, view, endpointAuthority))
          return undefined;
        if (result.status !== 'superseded')
          return { heldDigest: served(view, signIn, result.status) };
      } catch (error) {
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

  async function amendRejection(owner: Owner): Promise<void> {
    const { signIn } = owner;
    try {
      const endpointAuthority = options.endpointAuthority();
      if (!signIn || !alive(owner)) return;
      const view = await readCustody(owner, endpointAuthority);
      if (!alive(owner) || !readable(view, endpointAuthority)) return;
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
    } catch {}
  }

  function changed(entry: ClientCloudAccountEntry): void {
    if (!options.selected) return;
    revision += 1;
    const target = targetOf(entry);
    wanted = target;
    lastCommitted = target;
    for (const held of sessions.values()) {
      held.intent = { target, signOut: target.digest === null, settled: false };
      start(held, 'change', () => Promise.resolve(entry), target);
    }
  }

  return {
    observe(session): void {
      if (!options.selected || session.signal.aborted) return;
      const first = !sessions.has(session);
      if (first) sessions.set(session, { session, queue: Promise.resolve() });
      observeSignIn(session, session.lease.lease?.leaseId);
      if (first) {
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
      if (entry === null ? previous?.digest !== null : !following(entry))
        changed(entry);
    },
    rejectionChanged(entry): void {
      if (!options.selected || entry === null || !following(entry)) return;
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
      const signal = AbortSignal.any([
        given.signal,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ]);
      for (const [session, held] of sessions) {
        if (usable(session) !== client) continue;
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

const PEER_PROBE_OPERATION = 'core.integration.cloudAccount.provision';

export interface CloudAccountPeerSession {
  readonly client: {
    readonly manifest?: {
      has(kind: 'operations', name: string): boolean;
    };
    readonly identity?: { readonly daemonEpoch?: string };
  };
}

export interface CloudAccountCustodySession extends CloudAccountPeerSession {
  readonly signal: AbortSignal;
}

export interface CloudAccountPeerDeps {
  claimOwnership(options?: {
    readonly fresh?: boolean;
  }): Promise<'claimed' | 'refused'>;
  isLaunchingPeer(): boolean;
  openCustodySession(owner: AbortSignal): Promise<CloudAccountCustodySession>;
  readonly signal: AbortSignal;
  readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  warn(message: string, error?: unknown): void;
}

export type CloudAccountPeerOutcome =
  | 'peer'
  | 'custody_open'
  | 'not_peer'
  | 'unavailable'
  | 'closed';

export const CLOUD_ACCOUNT_CUSTODY_OPEN_BACKOFF_MS: readonly number[] = [
  1_000, 2_000, 4_000,
];

type CustodyState = 'idle' | 'opening' | 'open';

let custody: CustodyState = 'idle';
let custodySession: CloudAccountCustodySession | undefined;
let custodyOwner: AbortController | undefined;
let refusedDaemon: string | undefined;
let warnedRefusal: string | undefined;
let openingDaemon: string | undefined;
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

export async function ensureCloudAccountPeerSession(
  session: CloudAccountPeerSession,
  deps: CloudAccountPeerDeps,
): Promise<CloudAccountPeerOutcome> {
  let client: object;
  try {
    client = session.client;
  } catch {
    return 'closed';
  }
  const seen = judged.get(client);
  if (seen !== undefined) return seen;
  const peer = offersCustody(session);
  if (peer === null) return 'closed';
  const daemon = daemonOf(session);
  const outcome = peer ? 'peer' : await custodyFor(deps, daemon);
  if (
    outcome === 'peer' ||
    (outcome === 'not_peer' && refusedDaemon === daemon)
  )
    judged.set(client, outcome);
  return outcome;
}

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
  const offered = offersCustody(session);
  return offered === null ? 'unreadable' : offered ? 'held' : 'lost';
}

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

function nextCustodyOwner(deps: CloudAccountPeerDeps): AbortSignal {
  custodyOwner?.abort();
  custodyOwner = new AbortController();
  return AbortSignal.any([deps.signal, custodyOwner.signal]);
}

function custodyFor(
  deps: CloudAccountPeerDeps,
  daemon?: string,
): Promise<CloudAccountPeerOutcome> {
  if (custody === 'open') {
    const held = custodyStillHeld(deps);
    if (held === 'held') return Promise.resolve('custody_open');
    if (held === 'unreadable') return Promise.resolve('closed');
    custody = 'idle';
    custodySession = undefined;
    opening = undefined;
    openingDaemon = undefined;
  }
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
    const pending = opening;
    return pending.then(
      () => custodyFor(deps, daemon),
      () => custodyFor(deps, daemon),
    );
  }
  custody = 'opening';
  openingDaemon = daemon;
  const seq = ++roundSeq;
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
    if (claim === 'refused') {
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

function watchCustodySession(
  session: CloudAccountCustodySession,
  deps: CloudAccountPeerDeps,
): void {
  session.signal.addEventListener(
    'abort',
    () => {
      if (custody !== 'open' || custodySession !== session) return;
      custody = 'idle';
      custodySession = undefined;
      if (!deps.signal.aborted) void custodyFor(deps);
    },
    { once: true },
  );
}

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
