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

/**
 * The desktop publish flow (CAN-8018, T5 and step 14): one main-owned action
 * per `create` or `revise` that resolves the source, reads and prepares it
 * once, then stages, uploads and commits those bytes, and records the source
 * in the source index before answering. A poster (CAN-8231) is captured
 * from the same bytes while the content stages and uploads, then staged
 * against the content upload and uploaded (CAN-8238); a failed capture, a
 * poster that doesn't fit the quota, or a failed poster upload publishes the
 * revision without one.
 *
 * Idempotency: the UI mints one key per committed input; the steps use
 * `<key>:stage`, `<key>:poster` and `<key>:commit`, so a retry replays
 * `stage` (the same upload), repeats the identical `PUT`, replays the poster
 * stage and `commit`. A retry whose
 * source changed since the key's first attempt is refused with `conflict`
 * before anything is sent, and the caller mints a new key.
 *
 * A create whose commit answer is lost (a network failure, a timeout, or an
 * account switch after the commit) is remembered per account and source. The
 * next create for that source, whatever its key, first replays that commit
 * with its original key and parameters: the server answers the stored
 * artifact, which is indexed and returned, or refuses the upload, and only
 * then does a fresh create go ahead. So a retry with a different audience or
 * title never publishes a second artifact for one source.
 */

/** UI keys are at most this long, so the derived keys fit the 512 bound. */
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
  /** The revision's poster (CAN-8231), or null; never rejects. */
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

/**
 * Kinds after which a commit may still have gone through: the request may
 * have reached the server with its answer lost. Any other refusal is final.
 */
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

/** Posters kept per step key, so a retry stages the same poster again. */
const POSTER_LIMIT = 16;

/** A failure's kind and code for a log line; never server text. */
function failureSummary(error: unknown): string {
  if (!(error instanceof SharedArtifactHostedError)) return 'unexpected';
  return error.code === undefined ? error.kind : `${error.kind}, ${error.code}`;
}

function warnPosterSkipped(step: string, reason: string): void {
  logMainProcessWarn(
    `[shared-artifacts] Publishing without an artifact poster: its ${step} failed (${reason}).`,
  );
}

/** A create commit sent without a definitive answer. */
interface UnansweredCreate {
  readonly key: string;
  readonly uploadId: string;
  readonly title: string;
  readonly audience: SharedArtifactAudienceInput;
  readonly public: boolean;
}

/** A create commit's mode; `public` is sent only when the link starts on. */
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

/** What a scheduled republish (CAN-8019) asks the publisher to do. */
export interface SharedArtifactRepublishInput {
  readonly source: SharedArtifactSource;
  readonly artifactId: string;
  /** The automation's grant, from its main-written binding. */
  readonly grantId: string;
  /** From the trusted run context, never from tool arguments. */
  readonly automationId: string;
  /** The binding's account (D8): any other signed-in account is refused. */
  readonly expectedAccountId: string;
  /** The caller's key (a tool call's); the steps derive theirs from it. */
  readonly idempotencyKey: string;
}

export interface SharedArtifactRepublishOutcome {
  /** `unchanged`: the content equals the latest revision; nothing was sent. */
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
    /** Commits with the public link on (CAN-8225). */
    readonly public?: boolean;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  revise(input: {
    readonly artifactId: string;
    readonly source: SharedArtifactSource;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  /**
   * Publishes `source` as a new revision through an automation's standing
   * grant (CAN-8019): no person confirms it. Any failure leaves the latest
   * revision as it was, and nothing is retried in the background.
   */
  republish(
    input: SharedArtifactRepublishInput,
  ): Promise<SharedArtifactRepublishOutcome>;
  findBySource(source: SharedArtifactSource): Promise<SharedArtifact | null>;
  /**
   * The file or folder this account most recently published `artifactId`
   * from on this computer that still resolves to the same source and kind
   * (CAN-8227). Chat visuals are skipped. With none, the answer says why:
   * `chatVisual` when every entry is a chat visual, otherwise `notFound`
   * (CAN-8323). Reads only the local index; nothing is sent to the hosted
   * service.
   */
  findSource(artifactId: string): Promise<SharedArtifactSourceLookup>;
  /** Drops index entries this app recorded for an artifact it unshared. */
  forgetArtifact(accountId: string, artifactId: string): Promise<void>;
}

export function createSharedArtifactPublisher(
  deps: SharedArtifactPublishDeps = DEFAULT_DEPS,
): SharedArtifactPublisher {
  /** UI key -> what its first attempt staged, to detect a changed source. */
  const fingerprints = new Map<string, string>();
  /** Per account and source: the action in flight. */
  const inFlight = new Map<string, Promise<SharedArtifact>>();
  /** Per account and source: a create commit without a definitive answer. */
  const unansweredCreates = new Map<string, UnansweredCreate>();
  /**
   * Step key -> the poster its first attempt staged (CAN-8231). A capture is
   * not repeatable byte for byte, and a keyed stage replays only with its
   * first params, so a retry reuses it.
   */
  const posters = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly poster: SharedArtifactPosterCapture | null;
    }
  >();
  /** Artifact id -> where this process last indexed it, for unshare. */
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

  /** The poster for `key`'s bytes: the one already staged, or a new capture. */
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

  /**
   * Stages the poster against the content upload and PUTs it (CAN-8238). A
   * failure is logged with its kind and code, not thrown: the commit then
   * publishes the revision without a poster (CAN-8231). Once `stopped`
   * answers true (the content upload failed), the PUT is skipped.
   */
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
    // A replayed poster stage describes the first attempt's bytes.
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

  /**
   * PUTs the content. A replayed stage whose upload is closed answers
   * `uploadNotReady`: the first attempt's commit may have gone through with
   * its answer lost, so the caller replays `commit` or `republish` with the
   * same key, which answers the stored artifact or refuses the upload.
   */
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

  /**
   * Stages `prepared` and uploads it while its poster is captured, staged and
   * uploaded beside it (CAN-8238): the capture overlaps the content's stage
   * and upload instead of preceding them. Answers the content upload to
   * commit or republish once both are done; a failed content upload skips
   * the poster's remaining steps and is thrown once the poster branch has
   * settled (CAN-8247).
   */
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
    // Started once the stage request is on its way. Never rejects; a failed
    // capture publishes without a poster.
    const capturing = posterFor(key, prepared);
    const { upload } = await staging;
    // A replayed stage describes the first attempt's bytes.
    if (upload.maxBytes !== prepared.bytes.byteLength)
      throw sharedArtifactFailure('conflict');
    await requireCurrent(account);
    // A failed content PUT fails the publish, so the poster branch stops at
    // its next step and is settled before the publish answers (CAN-8247):
    // nothing of this attempt reaches the server after a retry starts.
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

  /**
   * Records a committed artifact in the source index. The artifact exists
   * whatever happens here, so a failed write is logged, not thrown: failing
   * the action would invite a retry that publishes a duplicate.
   */
  async function record(
    account: SharedArtifactAccount,
    resolved: ResolvedSharedArtifactSource,
    artifact: SharedArtifact,
  ): Promise<void> {
    // Never write the index under an account that is no longer signed in.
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

  /**
   * Replays an earlier create of this source whose commit answer was lost,
   * when this create uses another key. Answers its artifact, or undefined
   * when the server refused it (nothing was created) and a fresh create may
   * go ahead. A failure that is still ambiguous is thrown, never followed by
   * a second create. The replay sends the earlier parameters unchanged (its
   * key requires them), so when it made a public link and this create didn't
   * ask for one, the link is turned off before the artifact is answered
   * (CAN-8225): a replay never leaves more access than the person chose.
   * The link was live from the lost commit until then, so the artifact's
   * share events read `PUBLISHED:PUBLIC` followed by `REVOKED:PUBLIC`.
   */
  async function replayUnansweredCreate(
    account: SharedArtifactAccount,
    resolved: ResolvedSharedArtifactSource,
    key: string,
    wantsPublic: boolean,
  ): Promise<SharedArtifact | undefined> {
    const slot = sourceSlot(account, resolved);
    const pending = unansweredCreates.get(slot);
    // The same key replays `stage` and `commit` on its own.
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
    // The create stays remembered until its link is off (CAN-8234): if the
    // unpublish fails, a retry replays the stored commit and the same keyed
    // unpublish rather than publishing a second artifact.
    let answer = artifact;
    if (artifact.public.enabled && !wantsPublic) {
      try {
        answer = await deps.client(account).setPublic({
          artifactId: artifact.id,
          public: false,
          _meta: { idempotencyKey: `${pending.key}:unpublish` },
        });
      } catch (error) {
        // CAN-8245: a final refusal keeps failing every later create of
        // this source until the app restarts, so say why.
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
      // An update whose content matches the latest revision (a second click,
      // or nothing changed) publishes nothing and answers the artifact.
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
    // An account switch here keeps the create remembered, so the account's
    // next create of this source replays it instead of publishing again.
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
    // A second action for a source and target with one in flight gets its
    // result, whatever its title, audience or key: concurrent creates never
    // make two artifacts. The caller gets the artifact as committed,
    // audience included, and shows that, so a different audience it asked
    // for is visible to change afterwards. A revise never resolves with a
    // create's artifact, or the reverse.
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
      // The grant belongs to the binding's account only (D8).
      if (account.accountId !== input.expectedAccountId) throw grantRequired();
      const resolved = await deps.resolve(input.source);
      // A local refusal (tooLarge, unsupportedContent) sends nothing.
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
      // A9: the same comparison as an update's no-op (CAN-8018). Makes no
      // grant check, so a revoked grant shows only once the content changes.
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
        // Any other failure keeps the entry: falling through to a draft
        // would create a duplicate artifact.
        throw error;
      }
      if (artifact.kind !== entry.kind) return drop();
      // A taken-down artifact keeps its entry and opens in that state.
      if (artifact.takedown === null && !artifact.permissions.canEdit)
        return drop();
      indexed.set(artifact.id, { accountId: account.accountId, resolved });
      return artifact;
    },

    async findSource(artifactId) {
      const account = await deps.requireAccount();
      const entries = await deps.findEntries(account.accountId, artifactId);
      let onlyChatVisuals = entries.length > 0;
      // Newest first; an entry whose source moved or whose root is gone is
      // skipped for the next one that still keys the same source and kind.
      for (const match of entries) {
        const source = sharedArtifactSourceFromIndexKey(
          match.scope,
          match.sourceKey,
        );
        // A chat visual never changes, so it has nothing new to publish
        // (CAN-8232); an older file or folder entry may still.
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
      // An entry this process never saw drops on its next lookup (`not_found`).
      if (!known || known.accountId !== accountId) return;
      await deps
        .dropEntries(known.resolved.scope, accountId, { artifactId })
        .catch(() => undefined);
    },
  };
}

let sharedPublisher: SharedArtifactPublisher | null = null;

/**
 * The process's one publisher. The share dialog's IPC and the agent actions
 * share it, so its in-flight dedupe and lost-commit replay cover both: a
 * dialog create and an agent publish of one source never make two artifacts.
 */
export function getSharedArtifactPublisher(): SharedArtifactPublisher {
  sharedPublisher ??= createSharedArtifactPublisher();
  return sharedPublisher;
}
