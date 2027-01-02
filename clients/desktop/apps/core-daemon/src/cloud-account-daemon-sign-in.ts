import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  buildDaemonOAuthCloudAccountEntry,
  cloudAccountCredentialDigest,
  hasCloudAccountCredential,
  isDaemonIssuedCloudAccount,
  isGuestCloudAccount,
  swapsCloudAccount,
  swapsUnidentifiedCloudAccount,
  type CloudAccountRecord,
  type DaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS,
  type CanopyRetryDirective,
  type CoreCloudAccountSignInCompleteResult,
  type CoreCloudAccountSignInStartResult,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
  cloudConsentPageUrl,
  type DaemonCloudSignInClient,
  type DaemonCloudSignInTransport,
} from './cloud-account-sign-in';

export const CORE_CLOUD_ACCOUNT_DAEMON_SIGN_IN_OPERATIONS: readonly string[] = [
  'core.integration.cloudAccount.signIn.start',
  'core.integration.cloudAccount.signIn.complete',
  'core.integration.cloudAccount.signIn.cancel',
];

export const CLOUD_DAEMON_SIGN_IN_ATTEMPT_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 16;
const MAX_CODE_LENGTH = 4096;

const DEFINITIONS = {
  'core.integration.cloudAccount.signIn.start':
    CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS[
      'core.integration.cloudAccount.signIn.start'
    ],
  'core.integration.cloudAccount.signIn.complete':
    CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS[
      'core.integration.cloudAccount.signIn.complete'
    ],
  'core.integration.cloudAccount.signIn.cancel':
    CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS[
      'core.integration.cloudAccount.signIn.cancel'
    ],
};

interface Attempt {
  readonly leaseId: string;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly replace: boolean;
  readonly expiresAt: number;
}

type Authority = DaemonCloudAccountServices['authority'];
type AuthorityRead = Awaited<ReturnType<Authority['read']>>;
type UnavailableReason = Extract<
  AuthorityRead,
  { kind: 'unavailable' }
>['reason'];

export interface DaemonCloudAccountSignInOptions {
  readonly transport: DaemonCloudSignInTransport;
  readonly authority: Authority;
  readonly onCommitted: () => void;
  readonly client: DaemonCloudSignInClient;
  readonly vaultProtection: () => Promise<string>;
  readonly now?: () => number;
}

export interface DaemonCloudAccountSignIn {
  readonly module: RuntimeModule;
  leaseEnded(leaseId: string): void;
}

const NEVER: CanopyRetryDirective = { kind: 'never' };

function codeError(
  kind: CanopyOperationError['payload']['kind'],
  code: string,
  message: string,
  retry: CanopyRetryDirective = NEVER,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code: `core.integration.cloudAccount.${code}`,
    message,
    retry,
  });
}

const timedOut = (): CanopyOperationError =>
  codeError(
    'deadline_exceeded',
    'signInTimedOut',
    'This login has ended. Start a new one.',
  );
const callbackRejected = (): CanopyOperationError =>
  codeError(
    'failed_precondition',
    'callbackRejected',
    "That address isn't from this login. Paste the whole address the browser showed.",
  );
const exchangeFailed = (): CanopyOperationError =>
  codeError(
    'unavailable',
    'exchangeFailed',
    "The Cloud didn't complete the login. Start a new one.",
  );
const accountHeld = (): CanopyOperationError =>
  codeError(
    'failed_precondition',
    'accountHeld',
    'Another account is logged in. Log out first, or replace it.',
  );
const guestProtected = (): CanopyOperationError =>
  codeError(
    'failed_precondition',
    'guestProtected',
    'A guest session is connected; this login cannot replace it.',
  );
const superseded = (): CanopyOperationError =>
  codeError(
    'conflict',
    'superseded',
    'The account changed while logging in. Check the account, then try again.',
  );

function storageUnavailable(
  reason: UnavailableReason,
  attemptSpent = false,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.integration.cloudAccount.storageUnavailable',
    message: 'The account storage could not complete the request.',
    details: { reason },
    retry:
      reason === 'busy' && !attemptSpent
        ? { kind: 'same_request', delayMs: 1_000 }
        : NEVER,
  });
}

function protectionReason(state: string | null): UnavailableReason {
  return state === 'locked' || state === 'denied' || state === 'key_missing'
    ? state
    : 'unavailable';
}

const cancelled = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'cancelled',
    message: 'The login was cancelled.',
    retry: NEVER,
  });

function leaseOf(context: CanopyHandlerContext): string {
  const leaseId = context.lease?.leaseId;
  if (leaseId === undefined)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'A login needs a client lease.',
      retry: NEVER,
    });
  return leaseId;
}

function refuseHeld(
  record: CloudAccountRecord | null,
  replace: boolean,
  entry: { readonly apiKey: string; readonly account: unknown } | null,
): void {
  if (!hasCloudAccountCredential(record)) return;
  if (isGuestCloudAccount(record)) throw guestProtected();
  if (replace) return;
  if (
    entry === null
      ? swapsUnidentifiedCloudAccount(record, null)
      : swapsCloudAccount(record, entry.apiKey, entry.account)
  )
    throw accountHeld();
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

type Callback =
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'denied' }
  | { readonly kind: 'rejected' };

function readCallback(pasted: string, attempt: Attempt): Callback {
  const text = pasted.trim();
  let url: URL;
  try {
    url = new URL(text.includes('://') ? text : `http://${text}`);
  } catch {
    return { kind: 'rejected' };
  }
  if (`${url.origin}${url.pathname}` !== attempt.redirectUri)
    return { kind: 'rejected' };
  const single = (name: string): string | null => {
    const values = url.searchParams.getAll(name);
    return values.length === 1 ? (values[0] ?? null) : null;
  };
  const state = single('state');
  if (state === null || !sameSecret(state, attempt.state))
    return { kind: 'rejected' };
  if (url.searchParams.has('error')) return { kind: 'denied' };
  const code = single('code');
  return code && code.length <= MAX_CODE_LENGTH
    ? { kind: 'code', code }
    : { kind: 'rejected' };
}

export function createDaemonCloudAccountDaemonSignIn(
  options: DaemonCloudAccountSignInOptions,
): DaemonCloudAccountSignIn {
  const { authority, transport } = options;
  const now = options.now ?? Date.now;
  const attempts = new Map<string, Attempt>();
  const lifetime = new AbortController();

  function prune(): void {
    const at = now();
    for (const [id, attempt] of attempts)
      if (attempt.expiresAt <= at) attempts.delete(id);
  }

  function endLease(leaseId: string): void {
    for (const [id, attempt] of attempts)
      if (attempt.leaseId === leaseId) attempts.delete(id);
  }

  async function revoke(apiKey: string): Promise<void> {
    try {
      await transport.revokeKey(
        apiKey,
        AbortSignal.timeout(CLOUD_SIGN_IN_STEP_TIMEOUT_MS),
      );
    } catch {}
  }

  async function holds(apiKey: string): Promise<boolean> {
    const read = await authority
      .read({ settleMutations: true })
      .catch(() => null);
    return read?.kind === 'ok' && read.record?.apiKey === apiKey;
  }

  async function start(
    params: { readonly method: 'browser'; readonly replace?: boolean },
    context: CanopyHandlerContext,
  ): Promise<CoreCloudAccountSignInStartResult> {
    const leaseId = leaseOf(context);
    const cloud = await transport.cloudOrRefuse();
    const read = await authority.read({ settleMutations: true });
    if (read.kind === 'unavailable') throw storageUnavailable(read.reason);
    const replace = params.replace === true;
    refuseHeld(read.kind === 'ok' ? read.record : null, replace, null);
    const protection = await options.vaultProtection().catch(() => null);
    if (protection !== 'available')
      throw storageUnavailable(protectionReason(protection));
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const redirectUri = `http://127.0.0.1:${String(randomInt(49_152, 65_536))}/desktop-connect`;
    const expiresAt = now() + CLOUD_DAEMON_SIGN_IN_ATTEMPT_TTL_MS;
    if (context.signal.aborted) throw cancelled();
    prune();
    endLease(leaseId);
    while (attempts.size >= MAX_ATTEMPTS) {
      const oldest = attempts.keys().next().value;
      if (oldest === undefined) break;
      attempts.delete(oldest);
    }
    const attemptId = randomUUID();
    attempts.set(attemptId, {
      leaseId,
      state,
      verifier,
      redirectUri,
      replace,
      expiresAt,
    });
    return {
      attemptId,
      url: cloudConsentPageUrl(cloud, {
        state,
        codeChallenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
        redirectUri,
        client: options.client,
      }),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async function complete(
    params: { readonly attemptId: string; readonly callbackUrl: string },
    context: CanopyHandlerContext,
  ): Promise<CoreCloudAccountSignInCompleteResult> {
    const leaseId = leaseOf(context);
    prune();
    const attempt = attempts.get(params.attemptId);
    if (!attempt || attempt.leaseId !== leaseId) throw timedOut();
    const callback = readCallback(params.callbackUrl, attempt);
    if (callback.kind === 'rejected') throw callbackRejected();
    attempts.delete(params.attemptId);
    if (callback.kind === 'denied')
      throw codeError(
        'permission_denied',
        'providerDenied',
        'The login was declined in the browser.',
      );
    const observed = await authority.read({ settleMutations: true });
    if (observed.kind === 'unavailable')
      throw storageUnavailable(observed.reason, true);
    const observedGeneration =
      observed.kind === 'ok' ? observed.credentialGeneration : 0;
    const cloud = await transport.cloudOrRefuse();
    const exchanged = await transport
      .exchange(
        cloud,
        {
          code: callback.code,
          verifier: attempt.verifier,
          redirectUri: attempt.redirectUri,
          client: options.client,
          correlationId: createHash('sha256')
            .update(attempt.state)
            .digest('hex')
            .slice(0, 16),
        },
        lifetime.signal,
      )
      .catch(() => null);
    if (exchanged?.outcome !== 'signed_in') throw exchangeFailed();
    const built = buildDaemonOAuthCloudAccountEntry({
      tokenResponse: exchanged.tokenResponse,
      now: new Date(now()).toISOString(),
    });
    if (built.kind === 'invalid') {
      if (built.apiKey !== null) await revoke(built.apiKey);
      throw exchangeFailed();
    }
    const key = built.apiKey;
    if (context.signal.aborted) {
      await revoke(key);
      throw cancelled();
    }
    const seen: {
      previous: CloudAccountRecord | null;
      refusal: CanopyOperationError | null;
    } = { previous: null, refusal: null };
    let outcome: Awaited<ReturnType<Authority['connectVerified']>> | null;
    try {
      outcome = await authority.connectVerified({
        commandId: createHash('sha256')
          .update(
            JSON.stringify([
              context.caller.authorityId,
              'core.integration.cloudAccount.signIn.complete',
              params.attemptId,
            ]),
          )
          .digest('hex'),
        credentialDigest: cloudAccountCredentialDigest(key),
        replace: attempt.replace,
        signal: AbortSignal.any([context.signal, lifetime.signal]),
        verify: (previous, generation) => {
          seen.previous = previous;
          try {
            if (generation !== observedGeneration) throw superseded();
            refuseHeld(previous, attempt.replace, {
              apiKey: key,
              account: built.entry.account,
            });
          } catch (error) {
            if (error instanceof CanopyOperationError) seen.refusal = error;
            throw error;
          }
          return Promise.resolve(built.entry);
        },
      });
    } catch {
      outcome = null;
    }
    const committed =
      outcome?.kind === 'provisioned' || outcome?.kind === 'unchanged';
    if (!committed) {
      const unclear =
        outcome === null
          ? seen.refusal === null
          : outcome.kind === 'unavailable' &&
            outcome.reason === 'outcome_unknown';
      const kept = unclear && (await holds(key));
      if (!kept) {
        await revoke(key);
        if (seen.refusal !== null) throw seen.refusal;
        if (outcome?.kind === 'guest-protected') throw guestProtected();
        if (outcome?.kind === 'superseded') throw superseded();
        if (
          outcome?.kind === 'invalid' ||
          outcome?.kind === 'credential-rejected'
        )
          throw exchangeFailed();
        if (context.signal.aborted) throw cancelled();
        throw storageUnavailable(
          outcome?.kind === 'unavailable' ? outcome.reason : 'outcome_unknown',
          true,
        );
      }
    }
    try {
      options.onCommitted();
    } catch {}
    const previous = seen.previous;
    if (
      hasCloudAccountCredential(previous) &&
      isDaemonIssuedCloudAccount(previous) &&
      previous.apiKey !== key
    )
      void revoke(previous.apiKey);
    return {
      account: { connected: true, kind: 'oauth' },
      ...(built.guestDataMerged !== undefined && {
        guestDataMerged: built.guestDataMerged,
      }),
    };
  }

  function cancel(
    params: { readonly attemptId: string },
    context: CanopyHandlerContext,
  ): { readonly status: 'ended' } {
    const leaseId = leaseOf(context);
    if (attempts.get(params.attemptId)?.leaseId === leaseId)
      attempts.delete(params.attemptId);
    return { status: 'ended' };
  }

  const module = defineRuntimeModule({
    name: 'core.integration.cloudAccountDaemonSignIn',
    plane: 'core',
    services: [
      {
        name: 'daemon.cloudAccount.signIn',
        plane: 'core',
        required: false,
        stop: {
          4: (): Promise<void> => {
            lifetime.abort();
            attempts.clear();
            return Promise.resolve();
          },
        },
      },
    ],
    definitions: {
      queries: {},
      instructions: DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.integration.cloudAccount.signIn.start': start,
        'core.integration.cloudAccount.signIn.complete': complete,
        'core.integration.cloudAccount.signIn.cancel': cancel,
      },
      streams: {},
    },
  });
  return { module, leaseEnded: endLease };
}
