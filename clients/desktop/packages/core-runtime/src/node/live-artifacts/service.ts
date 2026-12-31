import type {
  LiveArtifact,
  LiveArtifactConnector as LiveArtifactConnectorGrant,
  LiveArtifactHostRefusal,
  LiveArtifactHostRenameOutcome,
  LiveArtifactHostUnshareOutcome,
  LiveArtifactServingStatus,
  LiveArtifactShareOutcome,
  LiveArtifactShareRefusal,
  SharedArtifactAudienceInput,
  SharedArtifactUnshareResult,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_ARTIFACT_ERROR_CODES,
  SHARED_ARTIFACT_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import type { LiveArtifactWorkspace } from '@canopy/protocol/shared-artifacts';
import {
  LiveArtifactHostedError,
  type LiveArtifactHostedClient,
} from './hosted-client';
import {
  LiveArtifactConnector,
  LiveArtifactTokenError,
  type LiveArtifactConnectorState,
  type LiveArtifactConnectorTiming,
} from './connector';
import type { LiveArtifactSocketFactory } from './gateway-connection';
import {
  probeLiveArtifactPort,
  type LiveArtifactPortGuardDeps,
  type LiveArtifactPortPolicy,
} from './port-guard';
import type { LiveArtifactShareRecord, LiveArtifactShareStore } from './store';

export interface LiveArtifactShareInput {
  readonly accountId?: string;
  readonly mode: 'agent' | 'person';
  readonly workspace: LiveArtifactWorkspace;
  readonly roots?: readonly string[];
  readonly port: number;
  readonly title: string;
  readonly audience?: SharedArtifactAudienceInput;
  readonly public?: boolean;
  readonly artifactId?: string;
  readonly idempotencyKey: string;
}

export interface LiveArtifactServiceDeps {
  readonly account: () => Promise<{
    readonly accountId: string;
    readonly client: LiveArtifactHostedClient;
  } | null>;
  readonly enabled: () => boolean;
  readonly deviceId: () => Promise<string>;
  readonly store: LiveArtifactShareStore;
  readonly guard: LiveArtifactPortGuardDeps;
  readonly socketFactory: LiveArtifactSocketFactory;
  readonly log: (
    message: string,
    fields: Record<string, number | string>,
  ) => void;
  readonly now?: () => number;
  readonly timing?: Partial<LiveArtifactConnectorTiming>;
}

export function sameLiveArtifactWorkspace(
  a: LiveArtifactWorkspace,
  b: LiveArtifactWorkspace,
): boolean {
  if (a.kind === 'project' && b.kind === 'project')
    return a.projectId === b.projectId && a.taskId === b.taskId;
  if (a.kind === 'bot' && b.kind === 'bot')
    return a.botId === b.botId && a.taskId === b.taskId;
  return false;
}

function hasAudience(
  artifact: LiveArtifact,
  audience: SharedArtifactAudienceInput,
): boolean {
  const { owner } = artifact;
  switch (audience.scope) {
    case 'private':
      return artifact.shareScope === 'private';
    case 'team':
      return (
        artifact.shareScope === 'team' &&
        owner.type === 'team' &&
        owner.teamId === audience.teamId
      );
    case 'organization':
      return (
        artifact.shareScope === 'organization' &&
        owner.type === 'organization' &&
        owner.organizationId === audience.organizationId
      );
  }
}

function refusalOf(
  error: unknown,
  audienceStep = false,
): LiveArtifactShareRefusal {
  if (!(error instanceof LiveArtifactHostedError)) return 'unavailable';
  switch (error.liveCode) {
    case LIVE_ARTIFACT_ERROR_CODES.disabled:
      return 'disabled';
    case LIVE_ARTIFACT_ERROR_CODES.tooMany:
      return 'tooMany';
    case LIVE_ARTIFACT_ERROR_CODES.portInUse:
      return 'portInUse';
    case LIVE_ARTIFACT_ERROR_CODES.notLive:
    case LIVE_ARTIFACT_ERROR_CODES.otherComputer:
      return 'notFound';
    default:
      break;
  }
  switch (error.code) {
    case SHARED_ARTIFACT_ERROR_CODES.publicSharingDisabled:
      return 'publicSharingDisabled';
    case SHARED_ARTIFACT_ERROR_CODES.publicationDisabled:
      return 'publicationDisabled';
    case SHARED_ARTIFACT_ERROR_CODES.takenDown:
      return 'takenDown';
    default:
      break;
  }
  if (
    error.kind === 'unauthenticated' ||
    error.kind === 'capability_unavailable'
  )
    return 'disabled';
  if (
    audienceStep &&
    (error.kind === 'not_found' || error.kind === 'permission_denied')
  )
    return 'audienceUnavailable';
  if (error.kind === 'not_found' || error.kind === 'permission_denied')
    return 'notFound';
  return 'unavailable';
}

function hostedRefusal(error: unknown): LiveArtifactHostRefusal {
  if (!(error instanceof LiveArtifactHostedError))
    return { status: 'refused', kind: 'unavailable' };
  const { kind, code, liveCode } = error;
  return {
    status: 'refused',
    kind,
    ...(code === undefined ? {} : { code }),
    ...(liveCode === undefined ? {} : { liveCode }),
  };
}

function tokenFailureOf(error: unknown): LiveArtifactTokenError {
  if (!(error instanceof LiveArtifactHostedError))
    return new LiveArtifactTokenError('unavailable');
  if (
    error.liveCode === LIVE_ARTIFACT_ERROR_CODES.notLive ||
    error.liveCode === LIVE_ARTIFACT_ERROR_CODES.otherComputer ||
    error.code === SHARED_ARTIFACT_ERROR_CODES.takenDown ||
    error.kind === 'not_found'
  )
    return new LiveArtifactTokenError('gone');
  if (
    error.liveCode === LIVE_ARTIFACT_ERROR_CODES.disabled ||
    error.kind === 'unauthenticated' ||
    error.kind === 'capability_unavailable'
  )
    return new LiveArtifactTokenError('disabled');
  return new LiveArtifactTokenError('unavailable');
}

function policyOf(record: LiveArtifactShareRecord): LiveArtifactPortPolicy {
  return record.mode === 'agent'
    ? { mode: 'agent', roots: record.roots, program: record.program }
    : { mode: 'person', program: record.program };
}

interface Served {
  record: LiveArtifactShareRecord;
  readonly connector: LiveArtifactConnector;
}

export class LiveArtifactService {
  private readonly now: () => number;
  private accountId: string | null = null;
  private readonly served = new Map<string, Served>();
  private resuming: Promise<void> | null = null;

  constructor(private readonly deps: LiveArtifactServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  async share(
    input: LiveArtifactShareInput,
  ): Promise<LiveArtifactShareOutcome> {
    if (!this.deps.enabled()) return { status: 'refused', reason: 'disabled' };
    let account: Awaited<ReturnType<LiveArtifactServiceDeps['account']>>;
    try {
      account = await this.deps.account();
    } catch {
      return { status: 'refused', reason: 'unavailable' };
    }
    if (input.accountId !== undefined && account?.accountId !== input.accountId)
      return { status: 'refused', reason: 'unavailable' };
    if (account === null) return { status: 'refused', reason: 'disabled' };
    await this.resumeFor(account.accountId);
    const roots = input.mode === 'agent' ? (input.roots ?? []) : [];
    if (input.mode === 'agent' && roots.length === 0)
      return { status: 'refused', reason: 'notInWorkspace' };
    const policy: LiveArtifactPortPolicy =
      input.mode === 'agent'
        ? { mode: 'agent', roots, program: null }
        : { mode: 'person', program: null };
    const verdict = await probeLiveArtifactPort(
      input.port,
      policy,
      this.deps.guard,
    );
    if (!verdict.ok) {
      const reason =
        verdict.reason === 'otherProgram'
          ? 'ownershipUnavailable'
          : verdict.reason;
      return { status: 'refused', reason };
    }
    let deviceId: string;
    try {
      deviceId = await this.deps.deviceId();
    } catch {
      return { status: 'refused', reason: 'unavailable' };
    }
    const base = {
      deviceId,
      workspace: input.workspace,
      port: input.port,
      mode: input.mode,
      roots,
      program: verdict.program,
    };
    if (input.artifactId !== undefined)
      return this.repoint(account, input, base, input.artifactId.toLowerCase());
    return this.createOrReuse(account, input, base);
  }

  status(artifactId: string): LiveArtifactServingStatus | null {
    const entry = this.served.get(artifactId.toLowerCase());
    return entry ? this.statusOf(entry) : null;
  }

  get servingAccountId(): string | null {
    return this.accountId;
  }

  list(): LiveArtifactServingStatus[] {
    return Array.from(this.served.values(), (entry) => this.statusOf(entry));
  }

  async rename(input: {
    readonly accountId: string;
    readonly artifactId: string;
    readonly title: string;
    readonly idempotencyKey: string;
  }): Promise<LiveArtifactHostRenameOutcome> {
    const { accountId, artifactId, title, idempotencyKey } = input;
    try {
      const account = await this.deps.account();
      if (account?.accountId !== accountId)
        return { status: 'refused', kind: 'unavailable' };
      const artifact = await account.client.rename({
        artifactId,
        title,
        _meta: { idempotencyKey },
      });
      return { status: 'answered', artifact };
    } catch (error) {
      return hostedRefusal(error);
    }
  }

  async unshare(input: {
    readonly accountId: string;
    readonly artifactId: string;
    readonly idempotencyKey: string;
  }): Promise<LiveArtifactHostUnshareOutcome> {
    const { accountId, artifactId, idempotencyKey } = input;
    let result: SharedArtifactUnshareResult;
    try {
      const account = await this.deps.account();
      if (account?.accountId !== accountId)
        return { status: 'refused', kind: 'unavailable' };
      result = await account.client.unshare({
        artifactId,
        _meta: { idempotencyKey },
      });
    } catch (error) {
      return hostedRefusal(error);
    }
    void this.forget(artifactId, accountId).catch(() => {
      this.deps.log('Unshared artifact could not be forgotten here', {
        artifactId,
      });
    });
    return { status: 'answered', ...result };
  }

  async forget(artifactId: string, accountId?: string): Promise<void> {
    const id = artifactId.toLowerCase();
    const entry = this.served.get(id);
    if (entry) {
      entry.connector.stop();
      this.served.delete(id);
    }
    const owner = accountId ?? this.accountId;
    if (owner !== null) await this.deps.store.remove(owner, id);
  }

  async resume(): Promise<void> {
    if (!this.deps.enabled()) {
      this.stopAll();
      return;
    }
    let account: Awaited<ReturnType<LiveArtifactServiceDeps['account']>>;
    try {
      account = await this.deps.account();
    } catch {
      return;
    }
    if (account === null) {
      this.stopAll();
      return;
    }
    await this.resumeFor(account.accountId);
  }

  wake(): void {
    for (const entry of this.served.values()) entry.connector.wake();
  }

  stopAll(): void {
    for (const entry of this.served.values()) entry.connector.stop();
    this.served.clear();
    this.accountId = null;
  }

  private async resumeFor(accountId: string): Promise<void> {
    while (this.resuming !== null) await this.resuming;
    if (!this.deps.enabled()) {
      this.stopAll();
      return;
    }
    if (this.accountId === accountId) return;
    const run = (async (): Promise<void> => {
      this.stopAll();
      this.accountId = accountId;
      const records = await this.deps.store.list(accountId).catch(() => []);
      if (this.accountId !== accountId) return;
      for (const record of records) this.serve(accountId, record);
    })();
    this.resuming = run;
    try {
      await run;
    } finally {
      if (this.resuming === run) this.resuming = null;
    }
  }

  private serve(accountId: string, record: LiveArtifactShareRecord): Served {
    const existing = this.served.get(record.artifactId);
    if (existing) {
      const before = existing.record;
      existing.record = record;
      const unchanged =
        before.port === record.port &&
        before.mode === record.mode &&
        before.program === record.program &&
        before.roots.join('\u0000') === record.roots.join('\u0000');
      if (!unchanged)
        existing.connector.repoint({
          port: record.port,
          policy: policyOf(record),
        });
      return existing;
    }
    const artifactId = record.artifactId;
    const connector: LiveArtifactConnector = new LiveArtifactConnector(
      { port: record.port, policy: policyOf(record) },
      {
        connectorToken: () => this.connectorToken(accountId, artifactId),
        socketFactory: this.deps.socketFactory,
        guard: this.deps.guard,
        now: this.now,
        log: this.deps.log,
        onState: (state) => this.stateChanged(accountId, artifactId, state),
        onProgram: (program) => {
          const entry = this.served.get(artifactId);
          if (!entry || entry.connector !== connector) return;
          entry.record = { ...entry.record, program, updatedAt: this.now() };
          void this.deps.store
            .put(accountId, entry.record)
            .catch(() => undefined);
        },
        ...(this.deps.timing === undefined ? {} : { timing: this.deps.timing }),
      },
    );
    const entry: Served = { record, connector };
    this.served.set(artifactId, entry);
    connector.start();
    return entry;
  }

  private stateChanged(
    accountId: string,
    artifactId: string,
    state: LiveArtifactConnectorState,
  ): void {
    if (state.kind !== 'ended') return;
    this.served.delete(artifactId);
    this.deps.log('Live artifact ended on this computer', {
      state: state.kind,
    });
    void this.deps.store.remove(accountId, artifactId).catch(() => undefined);
  }

  private async connectorToken(
    accountId: string,
    artifactId: string,
  ): Promise<LiveArtifactConnectorGrant> {
    if (!this.deps.enabled()) throw new LiveArtifactTokenError('disabled');
    let account: Awaited<ReturnType<LiveArtifactServiceDeps['account']>>;
    try {
      account = await this.deps.account();
    } catch {
      throw new LiveArtifactTokenError('unavailable');
    }
    if (account === null || account.accountId !== accountId)
      throw new LiveArtifactTokenError('disabled');
    const entry = this.served.get(artifactId);
    if (!entry) throw new LiveArtifactTokenError('gone');
    try {
      return await account.client.liveConnectorToken({
        artifactId,
        deviceId: entry.record.deviceId,
      });
    } catch (error) {
      throw tokenFailureOf(error);
    }
  }

  private async createOrReuse(
    account: {
      readonly accountId: string;
      readonly client: LiveArtifactHostedClient;
    },
    input: LiveArtifactShareInput,
    base: Omit<LiveArtifactShareRecord, 'artifactId' | 'updatedAt'>,
  ): Promise<LiveArtifactShareOutcome> {
    const { client } = account;
    let artifact: LiveArtifact;
    let created: boolean;
    if (input.audience === undefined) {
      const known = Array.from(this.served.values()).find(
        (entry) =>
          entry.record.port === input.port &&
          sameLiveArtifactWorkspace(entry.record.workspace, input.workspace),
      );
      if (!known) return { status: 'refused', reason: 'audienceRequired' };
      try {
        artifact = await client.liveGet(known.record.artifactId);
      } catch (error) {
        return { status: 'refused', reason: refusalOf(error) };
      }
      if (this.notAgentShare(input, artifact.id))
        return { status: 'refused', reason: 'sharedByPerson', artifact };
      created = false;
    } else {
      try {
        const result = await client.liveCreate({
          deviceId: base.deviceId,
          source: {
            type: 'localPort',
            workspace: input.workspace,
            port: input.port,
          },
          title: input.title,
          audience: input.audience,
          ...(input.public === undefined ? {} : { public: input.public }),
          _meta: { idempotencyKey: `${input.idempotencyKey}:live-create` },
        });
        artifact = result.artifact;
        created = result.created;
      } catch (error) {
        return {
          status: 'refused',
          reason: refusalOf(error, input.audience.scope !== 'private'),
        };
      }
      if (!created && this.notAgentShare(input, artifact.id))
        return { status: 'refused', reason: 'sharedByPerson', artifact };
    }
    const record: LiveArtifactShareRecord = {
      ...base,
      artifactId: artifact.id.toLowerCase(),
      updatedAt: this.now(),
    };
    await this.remember(account.accountId, record);
    if (created) {
      const entry = this.served.get(record.artifactId);
      return {
        status: 'created',
        artifact,
        serving: entry ? this.statusOf(entry) : this.offlineStatus(record),
      };
    }
    return this.applyAccess(account, input, artifact, record);
  }

  private async applyAccess(
    account: {
      readonly accountId: string;
      readonly client: LiveArtifactHostedClient;
    },
    input: LiveArtifactShareInput,
    found: LiveArtifact,
    record: LiveArtifactShareRecord,
  ): Promise<LiveArtifactShareOutcome> {
    const { client } = account;
    let artifact = found;
    let changed = false;
    const key = input.idempotencyKey;
    const turnOff =
      artifact.public.enabled &&
      (input.public === false ||
        (input.public === undefined && input.audience?.scope === 'private'));
    try {
      if (turnOff) {
        artifact = await client.liveSetPublic({
          artifactId: artifact.id,
          public: false,
          _meta: { idempotencyKey: `${key}:live-public-off` },
        });
        changed = true;
      }
      if (
        input.audience !== undefined &&
        !hasAudience(artifact, input.audience)
      ) {
        try {
          artifact = await client.liveUpdateAudience({
            artifactId: artifact.id,
            audience: input.audience,
            _meta: { idempotencyKey: `${key}:live-audience` },
          });
        } catch (error) {
          return {
            status: 'refused',
            reason: refusalOf(error, true),
            artifact,
          };
        }
        changed = true;
      }
      if (input.public === true && !artifact.public.enabled) {
        artifact = await client.liveSetPublic({
          artifactId: artifact.id,
          public: true,
          _meta: { idempotencyKey: `${key}:live-public-on` },
        });
        changed = true;
      }
    } catch (error) {
      return { status: 'refused', reason: refusalOf(error), artifact };
    }
    const entry = this.served.get(record.artifactId);
    return {
      status: changed ? 'updated' : 'unchanged',
      artifact,
      serving: entry ? this.statusOf(entry) : this.offlineStatus(record),
    };
  }

  private async repoint(
    account: {
      readonly accountId: string;
      readonly client: LiveArtifactHostedClient;
    },
    input: LiveArtifactShareInput,
    base: Omit<LiveArtifactShareRecord, 'artifactId' | 'updatedAt'>,
    artifactId: string,
  ): Promise<LiveArtifactShareOutcome> {
    const { client } = account;
    if (input.mode === 'agent') {
      const local = this.served.get(artifactId);
      if (!local) return { status: 'refused', reason: 'notFound' };
      if (local.record.mode === 'person') {
        try {
          return {
            status: 'refused',
            reason: 'sharedByPerson',
            artifact: await client.liveGet(artifactId),
          };
        } catch {
          return { status: 'refused', reason: 'sharedByPerson' };
        }
      }
    }
    let current: LiveArtifact;
    try {
      current = await client.liveGet(artifactId);
    } catch (error) {
      return { status: 'refused', reason: refusalOf(error) };
    }
    const source = current.live.source;
    if (
      !current.live.servedByCaller ||
      source === undefined ||
      source.deviceId !== base.deviceId ||
      !sameLiveArtifactWorkspace(source.workspace, input.workspace)
    )
      return { status: 'refused', reason: 'notFound' };
    let artifact = current;
    let status: 'repointed' | 'unchanged' = 'unchanged';
    if (source.port !== input.port) {
      try {
        artifact = await client.liveRepoint({
          artifactId,
          deviceId: base.deviceId,
          port: input.port,
          _meta: { idempotencyKey: `${input.idempotencyKey}:live-repoint` },
        });
      } catch (error) {
        return { status: 'refused', reason: refusalOf(error) };
      }
      status = 'repointed';
    }
    const record: LiveArtifactShareRecord = {
      ...base,
      artifactId,
      updatedAt: this.now(),
    };
    await this.remember(account.accountId, record);
    if (input.audience === undefined && input.public === undefined) {
      const entry = this.served.get(artifactId);
      return {
        status,
        artifact,
        serving: entry ? this.statusOf(entry) : this.offlineStatus(record),
      };
    }
    const moved = await this.applyAccess(account, input, artifact, record);
    if (moved.status === 'unchanged' && status === 'repointed')
      return { ...moved, status };
    return moved;
  }

  private notAgentShare(
    input: LiveArtifactShareInput,
    artifactId: string,
  ): boolean {
    return (
      input.mode === 'agent' &&
      this.served.get(artifactId.toLowerCase())?.record.mode !== 'agent'
    );
  }

  private async remember(
    accountId: string,
    record: LiveArtifactShareRecord,
  ): Promise<void> {
    await this.deps.store.put(accountId, record).catch((error: unknown) => {
      this.deps.log('Live artifact share could not be saved', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    });
    if (this.accountId === accountId) this.serve(accountId, record);
  }

  private statusOf(entry: Served): LiveArtifactServingStatus {
    const { state } = entry.connector;
    const last = entry.connector.lastConnected;
    return {
      artifactId: entry.record.artifactId,
      workspace: entry.record.workspace,
      port: entry.record.port,
      mode: entry.record.mode,
      connected: state.kind === 'connected',
      lastConnectedAt: last === null ? null : new Date(last).toISOString(),
      offlineReason: state.kind === 'offline' ? state.reason : null,
    };
  }

  private offlineStatus(
    record: LiveArtifactShareRecord,
  ): LiveArtifactServingStatus {
    return {
      artifactId: record.artifactId,
      workspace: record.workspace,
      port: record.port,
      mode: record.mode,
      connected: false,
      lastConnectedAt: null,
      offlineReason: null,
    };
  }
}
