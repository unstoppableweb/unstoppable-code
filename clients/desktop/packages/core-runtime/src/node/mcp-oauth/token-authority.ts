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

/** One read of the vault document. `document` is null before the first write. */
export interface McpOAuthTokenDocumentRead {
  readonly document: McpOAuthTokenDocument | null;
  /** The vault revision to pass back as `expectedRevision`; null when absent. */
  readonly revision: string | null;
}

export type McpOAuthTokenDocumentWrite =
  | { readonly kind: 'committed'; readonly revision: string }
  | { readonly kind: 'revision_conflict' }
  /** `admit` answered false; nothing was written. */
  | { readonly kind: 'refused' };

/**
 * The vault document the authority writes through (get/put with an
 * expected-revision CAS). CF-0a supplies the `mcp-oauth-tokens` family and
 * its codec; tests supply an in-memory one. Either method throws on an
 * outage; the authority reports that as unavailable, never as signed out.
 * A write that throws is treated as possibly landed.
 */
export interface McpOAuthTokenDocumentPort {
  read(): Promise<McpOAuthTokenDocumentRead>;
  /**
   * Admission contract: when `admit` is given, the port calls it
   * synchronously at the instant it decides to accept the write, with no
   * await in between (for CF-0a, right before the synchronous
   * `VaultFamilyWriter.put`), and returns `refused` without writing when it
   * answers false. A port that accepts after an await breaks the fence. A
   * fenced write committed without a true answer is reported as
   * unavailable, never as admitted.
   */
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
  /** Replaced by a new sign-in, or by a refresh that changed the scope. */
  | 'regranted';

export interface McpOAuthCredentialRevokedEvent {
  readonly serverId: string;
  readonly configId: string;
  readonly reason: McpOAuthRevocationReason;
}

/**
 * Fired after a committed write, as main's token store fires its listeners,
 * and after a write that threw (it may have landed). A throwing listener is
 * skipped.
 */
export interface McpOAuthTokenEvents {
  tokensChanged?(serverIds: readonly string[]): void;
  revoked?(event: McpOAuthCredentialRevokedEvent): void;
}

export type McpOAuthSaveGuard =
  /** The stored record must still be this revision (`missing` for none). */
  | { readonly kind: 'revision'; readonly revision: string }
  /** The stored grant must still be this one (see `mcpOAuthGrantIdentity`). */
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

/**
 * Admits a write at the vault's instant of acceptance (see
 * `McpOAuthTokenDocumentPort.write`): that put is the write's linearization
 * point. Asked once per put, and only when there is something to put.
 */
export interface McpOAuthWriteFence {
  /** False refuses the put; nothing is written. */
  readonly admit: () => boolean;
  /**
   * After each admitted put whose outcome is known: true when the vault
   * accepted it; false on a revision conflict (the retry asks `admit`
   * again). An outage leaves it unsettled, since the put may have landed;
   * the write then throws `McpOAuthTokenStoreUnavailableError`.
   */
  readonly settle?: (accepted: boolean) => void;
}

interface MutationOptions<T> {
  readonly fence?: McpOAuthWriteFence;
  /** Runs before and after the mutation; a rejection abandons the write. */
  readonly validateCurrent?: () => Promise<void>;
  /** The revocation a committed write publishes, from the attempt that committed. */
  readonly revocation?: (result: T) => McpOAuthRevocationReason | undefined;
}

/**
 * A mutation runs once per attempt on a fresh copy of the records, so a
 * revision-conflict retry starts over. It reports what it did by its return
 * value only: state captured across attempts would leak a lost attempt's
 * outcome into the committed one.
 */
type Mutation<T> = (records: Map<string, McpOAuthTokenEntry>) => T;

interface MutationOutcome<T> {
  /** False when the fence refused the put; true when written or nothing to write. */
  readonly committed: boolean;
  /** The result of the attempt that decided the outcome; undefined when refused. */
  readonly result: T | undefined;
}

const WRITE_CONFLICT_RETRIES = 3;

function mintRevision(): string {
  return randomBytes(16).toString('base64url');
}

function revisionOf(entry: McpOAuthTokenEntry | undefined): string {
  return liveMcpOAuthTokenRecord(entry)?.revision ?? MCP_OAUTH_MISSING_REVISION;
}

/** A scope string as a set, so order and spacing do not count as a change. */
function grantedScope(scope: string | undefined): string {
  return [...new Set((scope ?? '').split(/\s+/).filter(Boolean))]
    .sort()
    .join(' ');
}

/**
 * The daemon's MCP sign-in token authority (CAN-10239 slice 1, inert): the
 * one writer of the `mcp-oauth-tokens` document, with main's token-store
 * writers as its effects. Writes run one at a time on its document queue.
 * A caller that also holds a server lock takes it first (server lock, then
 * this queue); the authority never takes one itself.
 *
 * It keeps an in-memory projection of every record's non-secret facts,
 * rebuilt on open and after each committed write (and dropped, to be re-read,
 * after a write that threw), so a status read neither reads nor writes a token. Values are never cached in the projection.
 *
 * Nothing composes it yet; slice 2 binds it to the vault family.
 */
export class McpOAuthTokenAuthority implements McpOAuthStatusPort {
  private readonly document: McpOAuthTokenDocumentPort;
  private readonly events: McpOAuthTokenEvents;
  private readonly newRevision: () => string;
  private readonly now: () => Date;
  private projection: Map<string, McpOAuthRecordProjection> | null = null;
  private projectedRevision: string | null = null;
  /** Bumped on every projection install, so a slower read cannot replace a newer one. */
  private projectionGeneration = 0;
  private opening: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: {
    document: McpOAuthTokenDocumentPort;
    events?: McpOAuthTokenEvents;
    /** Default: 16 random bytes, base64url. */
    mintRevision?: () => string;
    now?: () => Date;
  }) {
    this.document = options.document;
    this.events = options.events ?? {};
    this.newRevision = options.mintRevision ?? mintRevision;
    this.now = options.now ?? ((): Date => new Date());
  }

  /**
   * Reads the document and builds the projection. Retried after a failure.
   * A read discarded because a write dropped the projection meanwhile reads
   * again (each drop is one write that threw), so the vault is not reported
   * unavailable while it answers.
   */
  async open(): Promise<void> {
    await this.projected();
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

  /** Non-secret cache revision of one config (main's `getMcpOAuthTokenRevision`). */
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

  /** The stored sign-in, secrets included, for resolution inside the daemon only. */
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

  /**
   * Main's `saveMcpOAuthTokenIfCurrent`: the sign-in commit and the refresh
   * save. `expected` requires the stored tokens and upstream to be unchanged
   * (a refresh); `guard` fences a sign-in to the grant or revision it saw.
   * Returns the new revision, or undefined when nothing was written.
   */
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
          revision: this.newRevision(),
        };
        records.set(key, next);
        return {
          revision: next.revision,
          // A new sign-in can be another principal or grant, and a refresh may
          // narrow the scope: either way the old grant's holders are revoked.
          regranted:
            stored !== undefined &&
            (!expected ||
              grantedScope(stored.scope) !== grantedScope(record.scope)),
        };
      },
      {
        fence: options.fence,
        revocation: (saved) => (saved?.regranted ? 'regranted' : undefined),
      },
    );
    return committed ? result?.revision : undefined;
  }

  /**
   * Main's `clearMcpOAuthToken`: a tombstone replaces the record, so a later
   * seed cannot undo the sign-out. True when this call cleared it (a
   * missing record counts, as in main). Every clear writes a tombstone at
   * now (or at the replaced entry's later time), even over a missing key or
   * an older tombstone: the legacy file may still hold the key, and the
   * newest-wins seed must lose to the latest clear. A key that held no live
   * record publishes no event.
   */
  async clear(
    serverId: string,
    configId: string,
    options: {
      expectedRevision?: string;
      validateCurrent?: () => Promise<void>;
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
        records.set(key, mcpOAuthTombstoneOver(entry, this.now()));
        return true;
      },
      {
        fence: options.fence,
        validateCurrent: options.validateCurrent,
        revocation: () => 'cleared',
      },
    );
    return committed && matched === true;
  }

  /**
   * Main's `clearMcpOAuthTokensForServer`: forced removal of a device server
   * whose definition cannot name its configs. Validates every key first.
   * Each of the server's entries, live or tombstone, gets a tombstone at now
   * (as `clear`); `cleared` counts the live records removed, as main's does.
   */
  async clearServer(
    serverId: string,
    validateCurrent?: () => Promise<void>,
  ): Promise<{ cleared: number }> {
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
        const now = this.now();
        // A tombstone keeps no ids; a device id has no colon, so the key
        // prefix names this server's configs.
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
      { validateCurrent, revocation: () => 'cleared' },
    );
    return { cleared: result ?? 0 };
  }

  /**
   * Main's `recordMcpOAuthTokenError`: a terminal refresh failure, or a
   * non-keyed sign-in callback error (which may create an errored record).
   */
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
        const updatedAt = this.now().toISOString();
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
              revision: this.newRevision(),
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
              revision: this.newRevision(),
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

  /** Main's `invalidateMcpOAuthAccessToken`: a rejected access token reads expired; the refresh grant stays. */
  async invalidateAccessToken(
    serverId: string,
    configId: string,
    accessToken: string,
    upstreamUrl: string,
  ): Promise<void> {
    await this.invalidateWhere(
      serverId,
      configId,
      upstreamUrl,
      (record) => record.accessToken === accessToken,
    );
  }

  /**
   * The stateless rejection (r3 correction 7): the caller names the token by
   * its SHA-256, so the token itself never crosses back.
   */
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

  /**
   * Main's `migratePluginMcpOAuthToken`: adopt the newest matching legacy
   * alias under the declared server's own id, unless that id holds a
   * sign-in or a clear at least as new, and tombstone every matching alias
   * in the same write. An outage leaves every record in place.
   */
  async adoptPluginAlias(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    sources: ReadonlyArray<{
      serverId: string;
      configId: string;
      allowDiscoveredClient: boolean;
    }>,
  ): Promise<void> {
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
        return;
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
          // A live destination keeps its sign-in; a cleared one keeps its
          // tombstone unless the alias is newer, as in the seed merge.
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
              revision: this.newRevision(),
            });
          // Remove matching aliases in the same write: disconnecting the new
          // identity must not resurrect an older account on the next read.
          const now = this.now();
          for (const match of matches)
            records.set(match.key, mcpOAuthTombstoneOver(match.record, now));
        },
        { revocation: () => 'migrated' },
      );
    } catch (error) {
      // Adoption is optional for declarations that never used app-managed
      // OAuth; an outage keeps inventory usable, as main's storage failure does.
      if (error instanceof McpOAuthTokenStoreUnavailableError) return;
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
            updatedAt: this.now().toISOString(),
          }),
          revision: this.newRevision(),
        });
        return true;
      },
      { revocation: () => 'invalidated' },
    );
    return invalidated === true;
  }

  /** A read that waits out queued writes, as main's `readTokenStoreSnapshot` does. */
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

  /**
   * Reads the vault and projects the result unless a projection was
   * installed while the read waited: that one (a committed write, or a later
   * read) is at least as new, and a delayed read must not undo it.
   */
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

  /** Forgets the projection; a read already in flight cannot reinstall it. */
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
      await options.validateCurrent?.();
      const before = new Map(
        Object.entries(read.document?.records ?? {}).map(([key, entry]) => [
          key,
          JSON.stringify(entry),
        ]),
      );
      const records = new Map(Object.entries(read.document?.records ?? {}));
      const result = mutation(records);
      await options.validateCurrent?.();
      const changed = Array.from(records).flatMap(([key, entry]) =>
        before.get(key) === JSON.stringify(entry) ? [] : [key],
      );
      if (changed.length === 0) return { committed: true, result };
      const document: McpOAuthTokenDocument = {
        version: 1,
        records: Object.fromEntries(records),
      };
      // The fence answers once per put, however often the port asks.
      let admitted: boolean | undefined;
      const admit = fence
        ? (): boolean => (admitted ??= fence.admit())
        : undefined;
      const settle = (accepted: boolean): void => {
        if (admitted !== true) return;
        try {
          fence?.settle?.(accepted);
        } catch {
          /* skipped, as a throwing listener is */
        }
      };
      let outcome: McpOAuthTokenDocumentWrite;
      try {
        outcome = await this.document.write(document, read.revision, admit);
      } catch {
        // The put may have landed (unless the fence refused it): leave it
        // unsettled, make the next status read re-read the vault, and publish
        // what a commit would. A revocation of a surviving credential is
        // harmless; a missed one is not.
        if (admitted !== false) {
          this.dropProjection();
          this.publish(
            changed,
            read.document,
            records,
            options.revocation?.(result),
          );
        }
        throw new McpOAuthTokenStoreUnavailableError();
      }
      if (outcome.kind === 'revision_conflict') {
        // Not accepted: the retry asks the fence again.
        settle(false);
        continue;
      }
      if (outcome.kind === 'refused') {
        // Only a fence that answered false may refuse; anything else is a
        // port fault, reported as unavailable rather than as a clean refusal.
        if (admitted !== false) throw new McpOAuthTokenStoreUnavailableError();
        return { committed: false, result: undefined };
      }
      this.project(document, outcome.revision);
      // A fenced put the port committed without the fence admitting it
      // breaks the port contract: the vault holds it, so status and
      // revocations follow, but the caller never hears it was admitted.
      const admittedOrUnfenced = !fence || admitted === true;
      if (admittedOrUnfenced) settle(true);
      this.publish(
        changed,
        read.document,
        records,
        options.revocation?.(result),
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
    reason: McpOAuthRevocationReason | undefined,
  ): void {
    const changed = changedKeys.flatMap((key) => {
      const record =
        liveMcpOAuthTokenRecord(records.get(key)) ??
        liveMcpOAuthTokenRecord(previous?.records[key]);
      return record
        ? [{ serverId: record.serverId, configId: record.configId }]
        : [];
    });
    try {
      // A tombstone for a key that held nothing changes no sign-in.
      if (changed.length > 0)
        this.events.tokensChanged?.(
          Array.from(new Set(changed.map((entry) => entry.serverId))),
        );
    } catch {
      /* skipped */
    } finally {
      if (reason)
        for (const entry of changed) {
          try {
            this.events.revoked?.({ ...entry, reason });
          } catch {
            /* skipped */
          }
        }
    }
  }
}
