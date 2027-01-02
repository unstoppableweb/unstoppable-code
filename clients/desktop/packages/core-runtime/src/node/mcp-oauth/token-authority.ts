import { randomBytes } from 'node:crypto';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import { McpOAuthTokenStoreUnavailableError } from './errors';
import {
  McpOAuthStatusUnavailableError,
  mcpOAuthStatusFacts,
  projectMcpOAuthRecord,
  type McpOAuthRecordProjection,
  type McpOAuthStatusFacts,
  type McpOAuthStatusPort,
  type McpOAuthStatusSubject,
} from './status';
import { mcpOAuthStoredUpstreamUrl, mcpOAuthTokenKey } from './subject';
import {
  MCP_OAUTH_MISSING_REVISION,
  copyTokenRecord,
  liveMcpOAuthTokenRecord,
  mcpOAuthAccessTokenSha256,
  mcpOAuthEntrySupersedes,
  mcpOAuthGrantIdentity,
  mcpOAuthTombstoneOver,
  type McpOAuthStoredTokenRecord,
  type McpOAuthTokenDocument,
  type McpOAuthTokenEntry,
  type McpOAuthTokenRecord,
} from './token-document';

export interface McpOAuthTokenDocumentRead {
  readonly document: McpOAuthTokenDocument | null;
  readonly revision: string | null;
}

export type McpOAuthTokenDocumentWrite =
  | { readonly kind: 'committed'; readonly revision: string }
  | { readonly kind: 'revision_conflict' }
  | { readonly kind: 'refused' };

export interface McpOAuthTokenDocumentPort {
  read(): Promise<McpOAuthTokenDocumentRead>;
  write(
    document: McpOAuthTokenDocument,
    expectedRevision: string | null,
    admit?: () => boolean,
  ): Promise<McpOAuthTokenDocumentWrite>;
}

export type McpOAuthRevocationReason =
  | 'cleared'
  | 'invalidated'
  | 'errored'
  | 'migrated'
  | 'regranted';

export type McpOAuthTokenChangeReason =
  | 'saved'
  | 'refreshed'
  | McpOAuthRevocationReason;

export interface McpOAuthTokenChangedEvent {
  readonly serverId: string;
  readonly configId: string;
  readonly reason: McpOAuthTokenChangeReason;
  readonly revision: string;
}

export interface McpOAuthTokenEvents {
  changed?(event: McpOAuthTokenChangedEvent): void;
  resync?(): void;
}

export type McpOAuthSaveGuard =
  | { readonly kind: 'revision'; readonly revision: string }
  | { readonly kind: 'grant'; readonly identity: string };

export interface McpOAuthErrorBinding {
  readonly revision?: string;
  readonly upstreamUrl?: string;
  readonly accessToken?: string;
}

export interface McpOAuthStoredToken extends McpOAuthTokenRecord {
  readonly revision: string;
  readonly grantIdentity: string;
}

export interface McpOAuthWriteFence {
  readonly admit: () => boolean;
  readonly settle?: (accepted: boolean) => void;
}

interface MutationOptions<T> {
  readonly fence?: McpOAuthWriteFence;
  readonly revocation?: (result: T) => McpOAuthRevocationReason | undefined;
  readonly change?: (result: T) => McpOAuthTokenChangeReason;
}

type Mutation<T> = (records: Map<string, McpOAuthTokenEntry>) => T;

interface MutationOutcome<T> {
  readonly committed: boolean;
  readonly result: T | undefined;
}

const WRITE_CONFLICT_RETRIES = 3;

function mintRevision(): string {
  return randomBytes(16).toString('base64url');
}

function revisionOf(entry: McpOAuthTokenEntry | undefined): string {
  return liveMcpOAuthTokenRecord(entry)?.revision ?? MCP_OAUTH_MISSING_REVISION;
}

function grantedScope(scope: string | undefined): string {
  return [...new Set((scope ?? '').split(/\s+/).filter(Boolean))]
    .sort()
    .join(' ');
}

export class McpOAuthTokenAuthority implements McpOAuthStatusPort {
  private readonly document: McpOAuthTokenDocumentPort;
  private readonly events: McpOAuthTokenEvents;
  private projection: Map<string, McpOAuthRecordProjection> | null = null;
  private projectedRevision: string | null = null;
  private projectionGeneration = 0;
  private opening: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: {
    document: McpOAuthTokenDocumentPort;
    events?: McpOAuthTokenEvents;
  }) {
    this.document = options.document;
    this.events = options.events ?? {};
  }

  async open(): Promise<void> {
    await this.projected();
  }

  async reload(): Promise<void> {
    await this.settledRead();
  }

  private async projected(): Promise<
    ReadonlyMap<string, McpOAuthRecordProjection>
  > {
    for (;;) {
      const projection = this.projection;
      if (projection) return projection;
      this.opening ??= this.readDocument()
        .then(() => undefined)
        .finally(() => {
          this.opening = null;
        });
      await this.opening;
    }
  }

  async statusFor(
    items: readonly McpOAuthStatusSubject[],
  ): Promise<readonly McpOAuthStatusFacts[]> {
    let projection: ReadonlyMap<string, McpOAuthRecordProjection>;
    try {
      projection = await this.projected();
    } catch {
      throw new McpOAuthStatusUnavailableError();
    }
    return items.map((item) =>
      mcpOAuthStatusFacts(
        projection.get(mcpOAuthTokenKey(item.serverId, item.configId)),
        item.binding,
      ),
    );
  }

  async revisionOf(serverId: string, configId: string): Promise<string> {
    const [facts] = await this.statusFor([
      {
        serverId,
        configId,
        binding: {
          upstreamUrl: null,
          clientIdConfigured: false,
          tokenUrlConfigured: false,
        },
      },
    ]);
    return facts?.revision ?? MCP_OAUTH_MISSING_REVISION;
  }

  async read(
    serverId: string,
    configId: string,
  ): Promise<McpOAuthStoredToken | null> {
    const document = await this.settledRead();
    const record = liveMcpOAuthTokenRecord(
      document?.records[mcpOAuthTokenKey(serverId, configId)],
    );
    if (!record) return null;
    return {
      ...copyTokenRecord(record),
      revision: record.revision,
      grantIdentity: mcpOAuthGrantIdentity(record),
    };
  }

  async credentialIdentity(
    serverId: string,
    configId: string,
  ): Promise<{ revision: string; grantIdentity: string }> {
    const document = await this.settledRead();
    const entry = document?.records[mcpOAuthTokenKey(serverId, configId)];
    return {
      revision: revisionOf(entry),
      grantIdentity: mcpOAuthGrantIdentity(liveMcpOAuthTokenRecord(entry)),
    };
  }

  async save(
    record: McpOAuthTokenRecord,
    options: {
      expected?: Pick<
        McpOAuthTokenRecord,
        'accessToken' | 'refreshToken' | 'upstreamUrl'
      >;
      guard?: McpOAuthSaveGuard;
      fence?: McpOAuthWriteFence;
    } = {},
  ): Promise<string | undefined> {
    const { committed, result } = await this.mutate(
      (records): { revision: string; regranted: boolean } | undefined => {
        const key = mcpOAuthTokenKey(record.serverId, record.configId);
        const entry = records.get(key);
        const stored = liveMcpOAuthTokenRecord(entry);
        const guard = options.guard;
        if (
          (guard?.kind === 'revision' &&
            revisionOf(entry) !== guard.revision) ||
          (guard?.kind === 'grant' &&
            mcpOAuthGrantIdentity(stored) !== guard.identity)
        )
          return undefined;
        const expected = options.expected;
        if (expected) {
          if (
            !stored ||
            stored.accessToken !== expected.accessToken ||
            stored.refreshToken !== expected.refreshToken ||
            stored.upstreamUrl !== expected.upstreamUrl
          )
            return undefined;
        }
        const next: McpOAuthStoredTokenRecord = {
          ...copyTokenRecord(record),
          revision: mintRevision(),
        };
        records.set(key, next);
        return {
          revision: next.revision,
          regranted:
            stored !== undefined &&
            (!expected ||
              grantedScope(stored.scope) !== grantedScope(record.scope)),
        };
      },
      {
        fence: options.fence,
        revocation: (saved) => (saved?.regranted ? 'regranted' : undefined),
        change: (saved) => {
          if (saved?.regranted) return 'regranted';
          return options.expected ? 'refreshed' : 'saved';
        },
      },
    );
    return committed ? result?.revision : undefined;
  }

  async clear(
    serverId: string,
    configId: string,
    options: {
      expectedRevision?: string;
      fence?: McpOAuthWriteFence;
    } = {},
  ): Promise<boolean> {
    const { committed, result: matched } = await this.mutate(
      (records): boolean => {
        const key = mcpOAuthTokenKey(serverId, configId);
        const entry = records.get(key);
        if (
          options.expectedRevision !== undefined &&
          revisionOf(entry) !== options.expectedRevision
        )
          return false;
        records.set(key, mcpOAuthTombstoneOver(entry, new Date()));
        return true;
      },
      {
        fence: options.fence,
        revocation: () => 'cleared',
      },
    );
    return committed && matched === true;
  }

  async clearServer(serverId: string): Promise<{ cleared: number }> {
    if (!/^[a-f0-9-]{1,256}$/.test(serverId))
      throw new Error('Invalid device MCP server id.');
    const { result } = await this.mutate(
      (records): number => {
        for (const [key, entry] of records) {
          const record = liveMcpOAuthTokenRecord(entry);
          if (
            record &&
            (!record.serverId ||
              !record.configId ||
              key !== mcpOAuthTokenKey(record.serverId, record.configId))
          )
            throw new Error('Invalid MCP OAuth token identity');
        }
        const now = new Date();
        const prefix = mcpOAuthTokenKey(serverId, '');
        let cleared = 0;
        for (const [key, entry] of Array.from(records)) {
          const record = liveMcpOAuthTokenRecord(entry);
          if (record ? record.serverId !== serverId : !key.startsWith(prefix))
            continue;
          records.set(key, mcpOAuthTombstoneOver(entry, now));
          if (record) cleared += 1;
        }
        return cleared;
      },
      { revocation: () => 'cleared' },
    );
    return { cleared: result ?? 0 };
  }

  async recordError(
    serverId: string,
    configId: string,
    lastError: string,
    binding?: McpOAuthErrorBinding,
    fence?: McpOAuthWriteFence,
  ): Promise<string | undefined> {
    const { committed, result: revision } = await this.mutate(
      (records): string | undefined => {
        const key = mcpOAuthTokenKey(serverId, configId);
        const entry = records.get(key);
        const record = liveMcpOAuthTokenRecord(entry);
        if (
          binding?.revision !== undefined &&
          revisionOf(entry) !== binding.revision
        )
          return undefined;
        const updatedAt = new Date().toISOString();
        if (
          binding?.accessToken !== undefined &&
          (!record || record.accessToken !== binding.accessToken)
        )
          return undefined;
        if (
          record &&
          binding?.upstreamUrl &&
          record.upstreamUrl !== binding.upstreamUrl
        )
          return undefined;
        const next: McpOAuthStoredTokenRecord = record
          ? {
              ...copyTokenRecord({
                ...record,
                upstreamUrl: binding?.upstreamUrl ?? record.upstreamUrl,
                lastError,
                updatedAt,
              }),
              revision: mintRevision(),
            }
          : {
              ...copyTokenRecord({
                serverId,
                configId,
                accessToken: '',
                upstreamUrl: binding?.upstreamUrl,
                tokenType: 'Bearer',
                updatedAt,
                lastError,
              }),
              revision: mintRevision(),
            };
        records.set(key, next);
        return next.revision;
      },
      {
        fence,
        revocation: () => 'errored',
      },
    );
    return committed ? revision : undefined;
  }

  async rejectAccessToken(request: {
    serverId: string;
    configId: string;
    upstreamUrl: string;
    accessTokenSha256: string;
  }): Promise<{ invalidated: boolean }> {
    const digest = request.accessTokenSha256.toLowerCase();
    const invalidated = await this.invalidateWhere(
      request.serverId,
      request.configId,
      request.upstreamUrl,
      (record) => mcpOAuthAccessTokenSha256(record.accessToken) === digest,
    );
    return { invalidated };
  }

  async adoptPluginAlias(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    sources: ReadonlyArray<{
      serverId: string;
      configId: string;
      allowDiscoveredClient: boolean;
    }>,
  ): Promise<{ readonly storeUnavailable: boolean }> {
    try {
      const destination = mcpOAuthTokenKey(definition.id, config.id);
      const snapshot = await this.settledRead();
      if (
        !sources.some((source) => {
          const key = mcpOAuthTokenKey(source.serverId, source.configId);
          return (
            key !== destination &&
            liveMcpOAuthTokenRecord(snapshot?.records[key]) !== undefined
          );
        })
      )
        return { storeUnavailable: false };
      const upstreamUrl = mcpOAuthStoredUpstreamUrl(definition.url ?? '');
      await this.mutate(
        (records): void => {
          const oauth = definition.oauth;
          const matches = sources.flatMap((source) => {
            const key = mcpOAuthTokenKey(source.serverId, source.configId);
            const record = liveMcpOAuthTokenRecord(records.get(key));
            if (
              key === destination ||
              !record ||
              record.upstreamUrl !== upstreamUrl
            )
              return [];
            if (
              oauth?.clientId
                ? record.clientId !== oauth.clientId
                : !source.allowDiscoveredClient
            )
              return [];
            if (
              oauth?.authorizationUrl &&
              oauth.authorizationUrl !== record.authorizationUrl
            )
              return [];
            if (oauth?.tokenUrl && oauth.tokenUrl !== record.tokenUrl)
              return [];
            return [{ key, record }];
          });
          matches.sort((a, b) =>
            b.record.updatedAt.localeCompare(a.record.updatedAt),
          );
          const newest = matches[0]?.record;
          if (!newest) return;
          const current = records.get(destination);
          if (
            !liveMcpOAuthTokenRecord(current) &&
            mcpOAuthEntrySupersedes(newest, current)
          )
            records.set(destination, {
              ...copyTokenRecord({
                ...newest,
                serverId: definition.id,
                configId: config.id,
              }),
              revision: mintRevision(),
            });
          const now = new Date();
          for (const match of matches)
            records.set(match.key, mcpOAuthTombstoneOver(match.record, now));
        },
        { revocation: () => 'migrated' },
      );
      return { storeUnavailable: false };
    } catch (error) {
      if (error instanceof McpOAuthTokenStoreUnavailableError)
        return { storeUnavailable: true };
      throw error;
    }
  }

  private async invalidateWhere(
    serverId: string,
    configId: string,
    upstreamUrl: string,
    matches: (record: McpOAuthStoredTokenRecord) => boolean,
  ): Promise<boolean> {
    const { result: invalidated } = await this.mutate(
      (records): boolean => {
        const key = mcpOAuthTokenKey(serverId, configId);
        const record = liveMcpOAuthTokenRecord(records.get(key));
        if (
          !record ||
          record.upstreamUrl !== mcpOAuthStoredUpstreamUrl(upstreamUrl)
        )
          return false;
        if (!matches(record)) return false;
        records.set(key, {
          ...copyTokenRecord({
            ...record,
            expiresAt: new Date(0).toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          revision: mintRevision(),
        });
        return true;
      },
      { revocation: () => 'invalidated' },
    );
    return invalidated === true;
  }

  private async settledRead(): Promise<McpOAuthTokenDocument | null> {
    for (;;) {
      const pending = this.queue;
      await pending;
      const document = await this.readDocument();
      if (pending === this.queue) return document;
    }
  }

  private async readDocument(): Promise<McpOAuthTokenDocument | null> {
    return (await this.readAndProject()).document;
  }

  private async readAndProject(): Promise<McpOAuthTokenDocumentRead> {
    const generation = this.projectionGeneration;
    let read: McpOAuthTokenDocumentRead;
    try {
      read = await this.document.read();
    } catch {
      throw new McpOAuthTokenStoreUnavailableError();
    }
    if (
      generation === this.projectionGeneration &&
      (!this.projection || this.projectedRevision !== read.revision)
    )
      this.project(read.document, read.revision);
    return read;
  }

  private project(
    document: McpOAuthTokenDocument | null,
    revision: string | null,
  ): void {
    this.projectionGeneration += 1;
    const projection = new Map<string, McpOAuthRecordProjection>();
    for (const [key, entry] of Object.entries(document?.records ?? {})) {
      const record = liveMcpOAuthTokenRecord(entry);
      if (record)
        projection.set(key, projectMcpOAuthRecord(record, record.revision));
    }
    this.projection = projection;
    this.projectedRevision = revision;
  }

  private dropProjection(): void {
    this.projectionGeneration += 1;
    this.projection = null;
    this.projectedRevision = null;
  }

  private mutate<T>(
    mutation: Mutation<T>,
    options: MutationOptions<T>,
  ): Promise<MutationOutcome<T>> {
    const next = this.queue.then(() => this.runMutation(mutation, options));
    this.queue = next.then(
      (): void => undefined,
      (): void => undefined,
    );
    return next;
  }

  private async runMutation<T>(
    mutation: Mutation<T>,
    options: MutationOptions<T>,
  ): Promise<MutationOutcome<T>> {
    const fence = options.fence;
    for (let attempt = 0; attempt < WRITE_CONFLICT_RETRIES; attempt += 1) {
      const read = await this.readAndProject();
      const before = new Map(
        Object.entries(read.document?.records ?? {}).map(([key, entry]) => [
          key,
          JSON.stringify(entry),
        ]),
      );
      const records = new Map(Object.entries(read.document?.records ?? {}));
      const result = mutation(records);
      const changed = Array.from(records).flatMap(([key, entry]) =>
        before.get(key) === JSON.stringify(entry) ? [] : [key],
      );
      if (changed.length === 0) return { committed: true, result };
      const document: McpOAuthTokenDocument = {
        version: 1,
        records: Object.fromEntries(records),
      };
      let admitted: boolean | undefined;
      const admit = fence
        ? (): boolean => (admitted ??= fence.admit())
        : undefined;
      const settle = (accepted: boolean): void => {
        if (admitted !== true) return;
        try {
          fence?.settle?.(accepted);
        } catch {}
      };
      let outcome: McpOAuthTokenDocumentWrite;
      try {
        outcome = await this.document.write(document, read.revision, admit);
      } catch {
        if (admitted !== false) {
          this.dropProjection();
          this.publish(changed, read.document, records, null);
        }
        throw new McpOAuthTokenStoreUnavailableError();
      }
      if (outcome.kind === 'revision_conflict') {
        settle(false);
        continue;
      }
      if (outcome.kind === 'refused') {
        if (admitted !== false) throw new McpOAuthTokenStoreUnavailableError();
        return { committed: false, result: undefined };
      }
      this.project(document, outcome.revision);
      const admittedOrUnfenced = !fence || admitted === true;
      if (admittedOrUnfenced) settle(true);
      this.publish(
        changed,
        read.document,
        records,
        options.change?.(result) ?? options.revocation?.(result) ?? null,
      );
      if (!admittedOrUnfenced) throw new McpOAuthTokenStoreUnavailableError();
      return { committed: true, result };
    }
    throw new McpOAuthTokenStoreUnavailableError();
  }

  private publish(
    changedKeys: readonly string[],
    previous: McpOAuthTokenDocument | null,
    records: ReadonlyMap<string, McpOAuthTokenEntry>,
    change: McpOAuthTokenChangeReason | null,
  ): void {
    const changed = changedKeys.flatMap((key) => {
      const record =
        liveMcpOAuthTokenRecord(records.get(key)) ??
        liveMcpOAuthTokenRecord(previous?.records[key]);
      return record
        ? [
            {
              serverId: record.serverId,
              configId: record.configId,
              revision: revisionOf(records.get(key)),
            },
          ]
        : [];
    });
    const notify = (call: () => void): void => {
      try {
        call();
      } catch {}
    };
    if (changed.length > 0 && change === null)
      notify(() => this.events.resync?.());
    else if (change !== null)
      for (const entry of changed)
        notify(() => this.events.changed?.({ ...entry, reason: change }));
  }
}
