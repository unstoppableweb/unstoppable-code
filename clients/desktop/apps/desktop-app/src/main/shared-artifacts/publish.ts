import type {
  SharedArtifactSource,
  SharedArtifactSourceLookup,
} from '@canopy/protocol/shared-artifacts';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  SHARED_ARTIFACT_ERROR_CODE_KINDS,
  SharedArtifactAudienceInputSchema,
  type SharedArtifact,
  type SharedArtifactAudienceInput,
  type SharedArtifactCommitParams,
  type SharedArtifactStageParams,
  type SharedArtifactUpload,
} from '@canopy/protocol/canopy-core';
import { MAX_SHARED_ARTIFACT_TITLE_LENGTH } from '@canopy/protocol/shared-artifacts';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  isCurrentSharedArtifactAccount,
  requireSharedArtifactAccount,
  type SharedArtifactAccount,
} from './gate';
import {
  createSharedArtifactHostedClient,
  sharedArtifactFailure,
  SharedArtifactHostedError,
  type SharedArtifactHostedClient,
} from './hosted-client';
import {
  captureSharedArtifactPoster,
  type CaptureSharedArtifactPoster,
  type SharedArtifactPosterCapture,
} from './poster';
import {
  sharedArtifactSourceFromIndexKey,
  type PreparedSharedArtifact,
  type ResolvedSharedArtifactSource,
} from './prepare';
import {
  dropSharedArtifactSourceEntries,
  findSharedArtifactSourceEntries,
  readSharedArtifactSourceEntry,
  writeSharedArtifactSourceEntry,
} from './source-index';
import {
  prepareSharedArtifactSource,
  resolveSharedArtifactSource,
} from './worker-sources';

export const MAX_SHARED_ARTIFACT_UI_KEY_LENGTH = 256;
const KEY = /^[\x21-\x7e]+$/;

export interface SharedArtifactPublishDeps {
  readonly requireAccount: () => Promise<SharedArtifactAccount>;
  readonly isCurrentAccount: (
    account: SharedArtifactAccount,
  ) => Promise<boolean>;
  readonly client: (
    account: SharedArtifactAccount,
  ) => SharedArtifactHostedClient;
  readonly resolve: typeof resolveSharedArtifactSource;
  readonly prepare: typeof prepareSharedArtifactSource;
  readonly readEntry: typeof readSharedArtifactSourceEntry;
  readonly writeEntry: typeof writeSharedArtifactSourceEntry;
  readonly dropEntries: typeof dropSharedArtifactSourceEntries;
  readonly findEntries: typeof findSharedArtifactSourceEntries;
  readonly capturePoster: CaptureSharedArtifactPoster;
}

const DEFAULT_DEPS: SharedArtifactPublishDeps = {
  requireAccount: requireSharedArtifactAccount,
  isCurrentAccount: isCurrentSharedArtifactAccount,
  client: (account) => createSharedArtifactHostedClient(account.credentials),
  resolve: resolveSharedArtifactSource,
  prepare: prepareSharedArtifactSource,
  readEntry: readSharedArtifactSourceEntry,
  writeEntry: writeSharedArtifactSourceEntry,
  dropEntries: dropSharedArtifactSourceEntries,
  findEntries: findSharedArtifactSourceEntries,
  capturePoster: captureSharedArtifactPoster,
};

function requireKey(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_SHARED_ARTIFACT_UI_KEY_LENGTH ||
    !KEY.test(value)
  )
    throw sharedArtifactFailure('invalid_argument');
  return value;
}

function requireTitle(value: unknown): string {
  if (typeof value !== 'string')
    throw sharedArtifactFailure('invalid_argument');
  const title = value.trim();
  if (title.length < 1 || title.length > MAX_SHARED_ARTIFACT_TITLE_LENGTH)
    throw sharedArtifactFailure('invalid_argument');
  return title;
}

const FINGERPRINT_LIMIT = 256;

const AMBIGUOUS_KINDS: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline_exceeded',
  'cancelled',
  'internal',
]);

function isAmbiguousFailure(error: unknown): boolean {
  return (
    !(error instanceof SharedArtifactHostedError) ||
    AMBIGUOUS_KINDS.has(error.kind)
  );
}

const POSTER_LIMIT = 16;

function failureSummary(error: unknown): string {
  if (!(error instanceof SharedArtifactHostedError)) return 'unexpected';
  return error.code === undefined ? error.kind : `${error.kind}, ${error.code}`;
}

function warnPosterSkipped(step: string, reason: string): void {
  logMainProcessWarn(
    `[shared-artifacts] Publishing without an artifact poster: its ${step} failed (${reason}).`,
  );
}

interface UnansweredCreate {
  readonly key: string;
  readonly uploadId: string;
  readonly title: string;
  readonly audience: SharedArtifactAudienceInput;
  readonly public: boolean;
}

function createMode(target: {
  readonly title: string;
  readonly audience: SharedArtifactAudienceInput;
  readonly public: boolean;
}): SharedArtifactCommitParams['mode'] {
  return {
    type: 'create',
    title: target.title,
    audience: target.audience,
    ...(target.public ? { public: true } : {}),
  };
}

export interface SharedArtifactRepublishInput {
  readonly source: SharedArtifactSource;
  readonly artifactId: string;
  readonly grantId: string;
  readonly automationId: string;
  readonly expectedAccountId: string;
  readonly idempotencyKey: string;
}

export interface SharedArtifactRepublishOutcome {
  readonly status: 'published' | 'unchanged';
  readonly artifact: SharedArtifact;
}

function grantRequired(): SharedArtifactHostedError {
  return sharedArtifactFailure(
    SHARED_ARTIFACT_ERROR_CODE_KINDS[SHARED_ARTIFACT_ERROR_CODES.grantRequired],
    SHARED_ARTIFACT_ERROR_CODES.grantRequired,
  );
}

export interface SharedArtifactPublisher {
  create(input: {
    readonly source: SharedArtifactSource;
    readonly title: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly public?: boolean;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  revise(input: {
    readonly artifactId: string;
    readonly source: SharedArtifactSource;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  republish(
    input: SharedArtifactRepublishInput,
  ): Promise<SharedArtifactRepublishOutcome>;
  findBySource(source: SharedArtifactSource): Promise<SharedArtifact | null>;
  findSource(artifactId: string): Promise<SharedArtifactSourceLookup>;
  forgetArtifact(accountId: string, artifactId: string): Promise<void>;
}

export function createSharedArtifactPublisher(
  deps: SharedArtifactPublishDeps = DEFAULT_DEPS,
): SharedArtifactPublisher {
  const fingerprints = new Map<string, string>();
  const inFlight = new Map<string, Promise<SharedArtifact>>();
  const unansweredCreates = new Map<string, UnansweredCreate>();
  const posters = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly poster: SharedArtifactPosterCapture | null;
    }
  >();
  const indexed = new Map<
    string,
    {
      readonly accountId: string;
      readonly resolved: ResolvedSharedArtifactSource;
    }
  >();

  function rememberFingerprint(key: string, fingerprint: string): void {
    const previous = fingerprints.get(key);
    if (previous !== undefined && previous !== fingerprint)
      throw sharedArtifactFailure('conflict');
    fingerprints.delete(key);
    fingerprints.set(key, fingerprint);
    if (fingerprints.size > FINGERPRINT_LIMIT) {
      const oldest = fingerprints.keys().next();
      if (!oldest.done) fingerprints.delete(oldest.value);
    }
  }

  async function posterFor(
    key: string,
    prepared: PreparedSharedArtifact,
  ): Promise<SharedArtifactPosterCapture | null> {
    const fingerprint = `${prepared.sha256}:${String(prepared.bytes.byteLength)}`;
    const known = posters.get(key);
    if (known !== undefined && known.fingerprint === fingerprint)
      return known.poster;
    let poster: SharedArtifactPosterCapture | null;
    try {
      poster = await deps.capturePoster(prepared);
    } catch {
      poster = null;
    }
    posters.delete(key);
    posters.set(key, { fingerprint, poster });
    if (posters.size > POSTER_LIMIT) {
      const oldest = posters.keys().next();
      if (!oldest.done) posters.delete(oldest.value);
    }
    return poster;
  }

  async function sendPoster(
    client: SharedArtifactHostedClient,
    upload: SharedArtifactUpload,
    poster: SharedArtifactPosterCapture,
    key: string,
    stopped: () => boolean,
  ): Promise<void> {
    let posterUpload: SharedArtifactUpload;
    try {
      ({ posterUpload } = await client.stagePoster({
        uploadId: upload.id,
        poster: {
          mediaType: poster.mediaType,
          byteLength: poster.bytes.byteLength,
          sha256: poster.sha256,
        },
        _meta: { idempotencyKey: `${key}:poster` },
      }));
    } catch (error) {
      warnPosterSkipped('stage', failureSummary(error));
      return;
    }
    if (posterUpload.maxBytes !== poster.bytes.byteLength) {
      warnPosterSkipped(
        'upload',
        `staged ${String(posterUpload.maxBytes)} bytes, captured ${String(poster.bytes.byteLength)}`,
      );
      return;
    }
    if (stopped()) return;
    try {
      await client.upload(posterUpload, poster.bytes, poster.mediaType);
    } catch (error) {
      warnPosterSkipped('upload', failureSummary(error));
    }
  }

  async function sendContent(
    client: SharedArtifactHostedClient,
    upload: SharedArtifactUpload,
    prepared: PreparedSharedArtifact,
  ): Promise<void> {
    try {
      await client.upload(upload, prepared.bytes, prepared.mediaType);
    } catch (error) {
      if (
        !(error instanceof SharedArtifactHostedError) ||
        error.code !== SHARED_ARTIFACT_ERROR_CODES.uploadNotReady
      )
        throw error;
    }
  }

  async function sendRevision(
    account: SharedArtifactAccount,
    client: SharedArtifactHostedClient,
    key: string,
    prepared: PreparedSharedArtifact,
    target: SharedArtifactStageParams['target'],
  ): Promise<SharedArtifactUpload> {
    const staging = client.stage({
      target,
      kind: prepared.kind,
      mediaType: prepared.mediaType,
      byteLength: prepared.bytes.byteLength,
      sha256: prepared.sha256,
      _meta: { idempotencyKey: `${key}:stage` },
    });
    const capturing = posterFor(key, prepared);
    const { upload } = await staging;
    if (upload.maxBytes !== prepared.bytes.byteLength)
      throw sharedArtifactFailure('conflict');
    await requireCurrent(account);
    let contentFailed = false;
    const content = sendContent(client, upload, prepared).catch(
      (error: unknown) => {
        contentFailed = true;
        throw error;
      },
    );
    const posterSent = capturing.then(async (poster) => {
      if (poster === null || contentFailed) return;
      await requireCurrent(account);
      if (contentFailed) return;
      await sendPoster(client, upload, poster, key, () => contentFailed);
    });
    const [sent, posted] = await Promise.allSettled([content, posterSent]);
    if (sent.status === 'rejected') throw sent.reason;
    if (posted.status === 'rejected') throw posted.reason;
    return upload;
  }

  async function requireCurrent(account: SharedArtifactAccount): Promise<void> {
    if (!(await deps.isCurrentAccount(account)))
      throw sharedArtifactFailure('unauthenticated');
  }

  function sourceSlot(
    account: SharedArtifactAccount,
    resolved: ResolvedSharedArtifactSource,
  ): string {
    return JSON.stringify([
      account.accountId,
      resolved.scope.projectId,
      resolved.scope.worktreeId,
      resolved.sourceKey,
    ]);
  }

  function rememberUnanswered(slot: string, create: UnansweredCreate): void {
    unansweredCreates.delete(slot);
    unansweredCreates.set(slot, create);
    if (unansweredCreates.size > FINGERPRINT_LIMIT) {
      const oldest = unansweredCreates.keys().next();
      if (!oldest.done) unansweredCreates.delete(oldest.value);
    }
  }

  async function record(
    account: SharedArtifactAccount,
    resolved: ResolvedSharedArtifactSource,
    artifact: SharedArtifact,
  ): Promise<void> {
    await requireCurrent(account);
    try {
      await deps.writeEntry(
        resolved.scope,
        account.accountId,
        resolved.sourceKey,
        { artifactId: artifact.id, kind: artifact.kind },
      );
    } catch {
      logMainProcessWarn(
        '[shared-artifacts] Could not record a published artifact in the source index.',
      );
    }
    indexed.set(artifact.id, { accountId: account.accountId, resolved });
  }

  async function replayUnansweredCreate(
    account: SharedArtifactAccount,
    resolved: ResolvedSharedArtifactSource,
    key: string,
    wantsPublic: boolean,
  ): Promise<SharedArtifact | undefined> {
    const slot = sourceSlot(account, resolved);
    const pending = unansweredCreates.get(slot);
    if (!pending || pending.key === key) return undefined;
    let artifact: SharedArtifact;
    try {
      artifact = await deps.client(account).commit({
        uploadId: pending.uploadId,
        mode: createMode(pending),
        _meta: { idempotencyKey: `${pending.key}:commit` },
      });
    } catch (error) {
      if (isAmbiguousFailure(error)) throw error;
      if (unansweredCreates.get(slot) === pending)
        unansweredCreates.delete(slot);
      return undefined;
    }
    await record(account, resolved, artifact);
    let answer = artifact;
    if (artifact.public.enabled && !wantsPublic) {
      try {
        answer = await deps.client(account).setPublic({
          artifactId: artifact.id,
          public: false,
          _meta: { idempotencyKey: `${pending.key}:unpublish` },
        });
      } catch (error) {
        logMainProcessWarn(
          `[shared-artifacts] A replayed artifact create could not turn its public link off (${failureSummary(error)}); it stays remembered so the next create tries again.`,
        );
        throw error;
      }
    }
    if (unansweredCreates.get(slot) === pending) unansweredCreates.delete(slot);
    return answer;
  }

  async function publish(input: {
    readonly account: SharedArtifactAccount;
    readonly resolved: ResolvedSharedArtifactSource;
    readonly source: SharedArtifactSource;
    readonly key: string;
    readonly target:
      | {
          readonly type: 'new';
          readonly title: string;
          readonly audience: SharedArtifactAudienceInput;
          readonly public: boolean;
        }
      | { readonly type: 'revision'; readonly artifactId: string };
  }): Promise<SharedArtifact> {
    const { account, resolved, key, target } = input;
    const prepared = await deps.prepare(input.source);
    if (prepared.kind !== resolved.kind)
      throw sharedArtifactFailure('invalid_argument');
    rememberFingerprint(
      key,
      `${prepared.sha256}:${String(prepared.bytes.byteLength)}:${prepared.mediaType}`,
    );
    const client = deps.client(account);
    if (target.type === 'revision') {
      const { artifact: current } = await client.get({
        artifactId: target.artifactId,
      });
      const latest = current.latestRevision;
      if (
        latest.sha256 === prepared.sha256 &&
        latest.byteLength === prepared.bytes.byteLength &&
        latest.mediaType === prepared.mediaType
      ) {
        await record(account, resolved, current);
        return current;
      }
    }
    const upload = await sendRevision(
      account,
      client,
      key,
      prepared,
      target.type === 'new'
        ? { type: 'new' }
        : { type: 'revision', artifactId: target.artifactId },
    );
    await requireCurrent(account);
    const slot = sourceSlot(account, resolved);
    const unanswered: UnansweredCreate | undefined =
      target.type === 'new'
        ? {
            key,
            uploadId: upload.id,
            title: target.title,
            audience: target.audience,
            public: target.public,
          }
        : undefined;
    if (unanswered) rememberUnanswered(slot, unanswered);
    let artifact: SharedArtifact;
    try {
      artifact = await client.commit({
        uploadId: upload.id,
        mode: target.type === 'new' ? createMode(target) : { type: 'revise' },
        _meta: { idempotencyKey: `${key}:commit` },
      });
    } catch (error) {
      if (
        unanswered &&
        !isAmbiguousFailure(error) &&
        unansweredCreates.get(slot) === unanswered
      )
        unansweredCreates.delete(slot);
      throw error;
    }
    await record(account, resolved, artifact);
    if (unanswered && unansweredCreates.get(slot) === unanswered)
      unansweredCreates.delete(slot);
    return artifact;
  }

  function serialized(
    account: SharedArtifactAccount,
    resolved: ResolvedSharedArtifactSource,
    target: string,
    run: () => Promise<SharedArtifact>,
  ): Promise<SharedArtifact> {
    const flightKey = JSON.stringify([
      account.accountId,
      resolved.scope.projectId,
      resolved.scope.worktreeId,
      resolved.sourceKey,
      target,
    ]);
    const running = inFlight.get(flightKey);
    if (running) return running;
    const started = run().finally(() => {
      if (inFlight.get(flightKey) === started) inFlight.delete(flightKey);
    });
    inFlight.set(flightKey, started);
    return started;
  }

  return {
    async create(input) {
      const key = requireKey(input.idempotencyKey);
      const title = requireTitle(input.title);
      const audience = SharedArtifactAudienceInputSchema.safeParse(
        input.audience,
      );
      if (!audience.success) throw sharedArtifactFailure('invalid_argument');
      if (input.public !== undefined && typeof input.public !== 'boolean')
        throw sharedArtifactFailure('invalid_argument');
      const isPublic = input.public === true;
      const account = await deps.requireAccount();
      const resolved = await deps.resolve(input.source);
      return serialized(
        account,
        resolved,
        'new',
        async () =>
          (await replayUnansweredCreate(account, resolved, key, isPublic)) ??
          publish({
            account,
            resolved,
            source: input.source,
            key,
            target: {
              type: 'new',
              title,
              audience: audience.data,
              public: isPublic,
            },
          }),
      );
    },

    async revise(input) {
      const key = requireKey(input.idempotencyKey);
      if (typeof input.artifactId !== 'string')
        throw sharedArtifactFailure('invalid_argument');
      const account = await deps.requireAccount();
      const resolved = await deps.resolve(input.source);
      return serialized(account, resolved, `revision:${input.artifactId}`, () =>
        publish({
          account,
          resolved,
          source: input.source,
          key,
          target: { type: 'revision', artifactId: input.artifactId },
        }),
      );
    },

    async republish(input) {
      const key = requireKey(input.idempotencyKey);
      const account = await deps.requireAccount();
      if (account.accountId !== input.expectedAccountId) throw grantRequired();
      const resolved = await deps.resolve(input.source);
      const prepared = await deps.prepare(input.source);
      if (prepared.kind !== resolved.kind)
        throw sharedArtifactFailure('invalid_argument');
      const client = deps.client(account);
      const { artifact: current } = await client.get({
        artifactId: input.artifactId,
      });
      if (current.takedown !== null)
        throw sharedArtifactFailure(
          SHARED_ARTIFACT_ERROR_CODE_KINDS[
            SHARED_ARTIFACT_ERROR_CODES.takenDown
          ],
          SHARED_ARTIFACT_ERROR_CODES.takenDown,
        );
      if (current.kind !== prepared.kind)
        throw sharedArtifactFailure(
          'invalid_argument',
          SHARED_ARTIFACT_ERROR_CODES.unsupportedContent,
        );
      const latest = current.latestRevision;
      if (
        latest.sha256 === prepared.sha256 &&
        latest.byteLength === prepared.bytes.byteLength &&
        latest.mediaType === prepared.mediaType
      )
        return { status: 'unchanged', artifact: current };
      const upload = await sendRevision(account, client, key, prepared, {
        type: 'revision',
        artifactId: input.artifactId,
        grantId: input.grantId,
      });
      await requireCurrent(account);
      const artifact = await client.republish({
        artifactId: input.artifactId,
        grantId: input.grantId,
        uploadId: upload.id,
        automationId: input.automationId,
        _meta: { idempotencyKey: `${key}:republish` },
      });
      return { status: 'published', artifact };
    },

    async findBySource(source) {
      const account = await deps.requireAccount();
      const resolved = await deps.resolve(source);
      const entry = await deps.readEntry(
        resolved.scope,
        account.accountId,
        resolved.sourceKey,
      );
      if (!entry) return null;
      const drop = async (): Promise<null> => {
        await deps
          .dropEntries(resolved.scope, account.accountId, {
            sourceKey: resolved.sourceKey,
          })
          .catch(() => undefined);
        return null;
      };
      if (entry.kind !== resolved.kind) return drop();
      let artifact: SharedArtifact;
      try {
        ({ artifact } = await deps
          .client(account)
          .get({ artifactId: entry.artifactId }));
      } catch (error) {
        if (
          error instanceof SharedArtifactHostedError &&
          error.kind === 'not_found'
        )
          return drop();
        throw error;
      }
      if (artifact.kind !== entry.kind) return drop();
      if (artifact.takedown === null && !artifact.permissions.canEdit)
        return drop();
      indexed.set(artifact.id, { accountId: account.accountId, resolved });
      return artifact;
    },

    async findSource(artifactId) {
      const account = await deps.requireAccount();
      const entries = await deps.findEntries(account.accountId, artifactId);
      let onlyChatVisuals = entries.length > 0;
      for (const match of entries) {
        const source = sharedArtifactSourceFromIndexKey(
          match.scope,
          match.sourceKey,
        );
        if (source?.type === 'chatVisual') continue;
        onlyChatVisuals = false;
        if (source === null) continue;
        let resolved: ResolvedSharedArtifactSource;
        try {
          resolved = await deps.resolve(source);
        } catch (error) {
          if (
            error instanceof SharedArtifactHostedError &&
            (error.kind === 'not_found' ||
              error.kind === 'invalid_argument' ||
              error.kind === 'failed_precondition')
          )
            continue;
          throw error;
        }
        if (
          resolved.sourceKey === match.sourceKey &&
          resolved.kind === match.kind
        )
          return { source };
      }
      return {
        source: null,
        reason: onlyChatVisuals ? 'chatVisual' : 'notFound',
      };
    },

    async forgetArtifact(accountId, artifactId) {
      const known = indexed.get(artifactId);
      indexed.delete(artifactId);
      if (!known || known.accountId !== accountId) return;
      await deps
        .dropEntries(known.resolved.scope, accountId, { artifactId })
        .catch(() => undefined);
    },
  };
}

let sharedPublisher: SharedArtifactPublisher | null = null;

export function getSharedArtifactPublisher(): SharedArtifactPublisher {
  sharedPublisher ??= createSharedArtifactPublisher();
  return sharedPublisher;
}
