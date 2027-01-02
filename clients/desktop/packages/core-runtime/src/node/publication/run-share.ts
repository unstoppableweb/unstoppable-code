import { randomUUID } from 'node:crypto';
import {
  CanopyJsonValueSchema,
  type CanopyErrorKind,
  type PublicationRunShareFailure,
  type PublicationRunShareParams,
  type PublicationRunShareResult,
  type PublicationRunUnshareResult,
} from '@canopy/protocol/canopy-core';
import type { SharedRunCreateRequest } from '@canopy/protocol/runs';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
  CloudAccountResponse,
} from '../cloud-account/request-port';
import {
  sharedRunCommentKey,
  type SharedRunCommentTarget,
} from './run-comment-keys';
import type {
  RunShareRegistration,
  RunShareRegistrationStore,
} from './run-share-registrations';

export const RUN_SHARE_REGISTRATION_RETRY_MS = 60_000;
export const RUN_SHARE_REGISTRATION_ATTEMPTS = 10;

const RUNS_CAPABILITY = 'runs-crud-v1';
const SHARE_STOPPED = 'Sharing was stopped.';
const ACCOUNT_CHANGED = 'The signed-in account changed while sharing.';

type CloudFailure = NonNullable<PublicationRunShareFailure['cloud']>;

export type PreparedRunShare =
  | { readonly kind: 'refused'; readonly result: PublicationRunShareResult }
  | { readonly kind: 'ready'; readonly payload: SharedRunCreateRequest };

export interface RunShareAttempt {
  readonly accountId: string;
  readonly signal: AbortSignal;
  readonly beforeUpload: () => Promise<void>;
}

export interface RunSharePorts {
  readonly requests: CloudAccountRequestPort;
  readonly apiPrefix: string;
  supports(capability: string, account?: string): Promise<boolean | null>;
  prepare(
    params: PublicationRunShareParams,
    attempt: RunShareAttempt,
  ): Promise<PreparedRunShare>;
  register(
    target: SharedRunCommentTarget & {
      readonly externalId: string;
      readonly accountId: string;
    },
  ): Promise<void>;
  unregister(
    target: SharedRunCommentTarget,
    externalId: string,
  ): Promise<unknown>;
  readonly registrations: RunShareRegistrationStore;
  readonly reportRegistrationFailure?: (
    chat: SharedRunCommentTarget,
    error: unknown,
  ) => void;
}

export interface RunShares {
  start(): Promise<void>;
  close(): Promise<void>;
  share(
    params: PublicationRunShareParams,
    accountId: string,
    signal: AbortSignal,
  ): Promise<PublicationRunShareResult>;
  stop(
    chat: SharedRunCommentTarget,
    accountId: string,
    unshare: () => Promise<PublicationRunUnshareResult>,
  ): Promise<PublicationRunUnshareResult>;
}

interface RunningShare {
  readonly accountId: string;
  readonly makesPage: boolean;
  readonly stops: Set<Promise<(() => Promise<unknown>) | undefined>>;
  mayHavePage: boolean;
}

interface ChatWork {
  readonly shares: Set<RunningShare>;
  pending: number;
  last: Promise<unknown>;
}

interface PendingRegistration {
  readonly run: RunShareRegistration;
  stopped: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export function runShareError(
  kind: CanopyErrorKind,
  message: string,
  failure: PublicationRunShareFailure,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: message.slice(0, 4_096),
    details: CanopyJsonValueSchema.parse({ share: failure }),
    retry: { kind: 'never' },
  });
}

function cloudError(
  kind: CanopyErrorKind,
  writeSent: boolean,
  cloud: CloudFailure,
): CanopyOperationError {
  return runShareError(kind, cloud.message, {
    writeSent,
    cloud: { ...cloud, message: cloud.message.slice(0, 4_096) },
  });
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Reflect.get(value, name)
    : undefined;
}

function shortText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    ? value
    : undefined;
}

function serverDetail(body: unknown): Pick<
  CloudFailure,
  'serverCode' | 'serverReason' | 'validated'
> & {
  readonly message?: string;
} {
  const error = field(body, 'error');
  const message = typeof error === 'string' ? error : field(error, 'message');
  const serverCode =
    shortText(field(error, 'code')) ?? shortText(field(body, 'code'));
  const serverReason = shortText(field(body, 'reason'));
  const validated = typeof message === 'string' && message.trim().length > 0;
  return {
    validated,
    ...(validated ? { message } : {}),
    ...(serverCode ? { serverCode } : {}),
    ...(serverReason ? { serverReason } : {}),
  };
}

function httpError(
  response: Pick<
    CloudAccountResponse,
    'status' | 'body' | 'requestId' | 'retryAfterMs'
  >,
): CanopyOperationError {
  const { message, ...detail } = serverDetail(response.body);
  return cloudError(
    response.status === 401 ? 'unauthenticated' : 'unavailable',
    true,
    {
      code: 'http-error',
      message: message ?? `${response.status}`,
      status: response.status,
      ...(response.requestId === undefined
        ? {}
        : { requestId: response.requestId.slice(0, 256) }),
      ...(response.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: response.retryAfterMs }),
      ...detail,
    },
  );
}

function refusalError(
  refusal: CloudAccountRequestRefusal,
): CanopyOperationError {
  switch (refusal.reason) {
    case 'inactive':
    case 'no_cloud':
    case 'signed_out':
    case 'session_expired':
      return cloudError('unauthenticated', false, {
        code: 'missing-api-key',
        message: 'Sign in to your cloud account to share this run.',
        validated: false,
      });
    case 'account_mismatch':
      return runShareError('failed_precondition', ACCOUNT_CHANGED, {
        writeSent: false,
      });
    case 'rejected':
      return httpError({ ...refusal, status: 401, body: refusal.body });
    case 'unavailable':
    case 'stale':
    case 'source_failed':
      return cloudError('unavailable', false, {
        code: 'network-error',
        message: 'The cloud account is unavailable. Try again.',
        validated: false,
      });
    case 'audience':
    case 'path':
    case 'invalid_request':
      return runShareError('internal', 'The share could not be sent.', {
        writeSent: false,
      });
    case 'invalid_response':
      return cloudError('unavailable', true, {
        code: 'invalid-response',
        message: 'The cloud gave an answer that could not be read.',
        validated: false,
      });
    case 'revoked':
    case 'unreachable':
      return cloudError('unavailable', true, {
        code: 'network-error',
        message: 'The cloud could not be reached.',
        validated: false,
      });
  }
}

export function createRunShares(ports: RunSharePorts): RunShares {
  const chatWork = new Map<string, ChatWork>();
  const registrations = new Map<string, PendingRegistration>();
  const closing = new AbortController();
  let loaded: Promise<void> = Promise.resolve();

  const accountKey = (
    chat: SharedRunCommentTarget,
    accountId: string,
  ): string => `${sharedRunCommentKey(chat)}\n${accountId}`;

  const workOf = (chat: SharedRunCommentTarget): ChatWork => {
    const key = sharedRunCommentKey(chat);
    const work = chatWork.get(key) ?? {
      shares: new Set(),
      pending: 0,
      last: Promise.resolve(),
    };
    chatWork.set(key, work);
    return work;
  };

  const afterEarlierWork = <R>(
    chat: SharedRunCommentTarget,
    run: () => Promise<R>,
  ): Promise<R> => {
    const work = workOf(chat);
    const earlier = work.last;
    const result = earlier.then(run);
    work.pending += 1;
    work.last = Promise.allSettled([result, earlier]).then(() => {
      work.pending -= 1;
      if (work.pending === 0) chatWork.delete(sharedRunCommentKey(chat));
    });
    return result;
  };

  const savePending = async (): Promise<void> => {
    await ports.registrations
      .save(
        [...registrations.values()]
          .filter(({ run }) => run.attempts > 0)
          .map(({ run }) => run),
      )
      .catch(() => undefined);
  };

  const forget = async (
    key: string,
    held: PendingRegistration,
  ): Promise<void> => {
    if (held.timer) clearTimeout(held.timer);
    if (registrations.get(key) !== held) return;
    registrations.delete(key);
    if (held.run.attempts > 0) await savePending();
  };

  const register = async (
    key: string,
    held: PendingRegistration,
  ): Promise<void> => {
    if (registrations.get(key) !== held) return;
    const { attempts, ...run } = held.run;
    try {
      await ports.register(run);
      if (held.stopped) await ports.unregister(run, run.externalId);
      await forget(key, held);
    } catch (error) {
      ports.reportRegistrationFailure?.(run, error);
      if (registrations.get(key) !== held) return;
      if (attempts + 1 >= RUN_SHARE_REGISTRATION_ATTEMPTS) {
        await forget(key, held);
        return;
      }
      const next: PendingRegistration = {
        run: { ...held.run, attempts: attempts + 1 },
        stopped: false,
      };
      registrations.set(key, next);
      retryLater(key, next);
      await savePending();
    }
  };

  const retryLater = (key: string, held: PendingRegistration): void => {
    if (closing.signal.aborted) return;
    held.timer = setTimeout(() => {
      void register(key, held);
    }, RUN_SHARE_REGISTRATION_RETRY_MS);
    held.timer.unref?.();
  };

  const stopsOf = async ({
    stops,
  }: RunningShare): Promise<(() => Promise<unknown>)[]> =>
    (await Promise.all(stops)).flatMap((finish) => (finish ? [finish] : []));

  const stopped = (writeSent: boolean): CanopyOperationError =>
    runShareError('cancelled', SHARE_STOPPED, { writeSent });

  const rejectIfStopped = async (share: RunningShare): Promise<void> => {
    if ((await stopsOf(share)).length > 0) throw stopped(false);
  };

  const wasStopped = async (share: RunningShare): Promise<boolean> => {
    const stops = await stopsOf(share);
    if (stops.length === 0) return false;
    if (!share.makesPage) return true;
    const finished = await Promise.allSettled(stops.map((finish) => finish()));
    return finished.some(({ status }) => status === 'fulfilled');
  };

  const createPage = async (
    payload: SharedRunCreateRequest,
    accountId: string,
    signal: AbortSignal,
  ): Promise<string> => {
    const supported = await ports.supports(RUNS_CAPABILITY, accountId);
    if (supported === false)
      throw cloudError('capability_unavailable', false, {
        code: 'unsupported-capability',
        message: 'This server does not support shared runs.',
        validated: false,
      });
    if (supported !== true)
      throw cloudError('unavailable', false, {
        code: 'network-error',
        message: 'Shared runs could not be confirmed on this server.',
        validated: false,
      });
    if (signal.aborted)
      throw runShareError('cancelled', 'Sharing was cancelled.', {
        writeSent: false,
      });
    const response = await ports.requests.request({
      audience: { operation: 'core.publication.run.share', key: randomUUID() },
      method: 'POST',
      path: `${ports.apiPrefix}/runs`,
      body: payload,
      expectedAccountId: accountId,
      requireValidated401: true,
      keepRefusalStatusOnBodyError: true,
    });
    if (response.kind === 'refused') throw refusalError(response);
    if (response.status < 200 || response.status > 299)
      throw httpError(response);
    const externalId = shortText(field(response.body, 'externalId'));
    if (externalId === undefined)
      throw refusalError({ kind: 'refused', reason: 'invalid_response' });
    return externalId;
  };

  const publish = async (
    params: PublicationRunShareParams,
    share: RunningShare,
    signal: AbortSignal,
  ): Promise<PublicationRunShareResult> => {
    const { accountId } = share;
    const prepared = await ports.prepare(params, {
      accountId,
      signal,
      beforeUpload: async () => {
        const current = await ports.requests.current();
        if (current.kind === 'refused') throw refusalError(current);
        if (current.accountId !== accountId)
          throw refusalError({ kind: 'refused', reason: 'account_mismatch' });
        await rejectIfStopped(share);
        share.mayHavePage = true;
      },
    });
    if (prepared.kind === 'refused') return prepared.result;
    const externalId = await createPage(prepared.payload, accountId, signal);
    const { projectId, worktreeId, chatId } = params;
    const key = accountKey(params, accountId);
    const earlier = registrations.get(key);
    if (earlier?.timer) clearTimeout(earlier.timer);
    const held: PendingRegistration = {
      run: {
        projectId,
        worktreeId,
        chatId,
        externalId,
        accountId,
        attempts: 0,
      },
      stopped: false,
    };
    registrations.set(key, held);
    await register(key, held);
    if (earlier && earlier.run.attempts > 0) await savePending();
    return { status: 'shared', externalId };
  };

  return {
    start: () => {
      loaded = ports.registrations.load().then((pending) => {
        for (const run of pending) {
          const key = accountKey(run, run.accountId);
          if (registrations.has(key)) continue;
          const held = { run, stopped: false };
          registrations.set(key, held);
          void register(key, held);
        }
      });
      return loaded;
    },

    close: async () => {
      closing.abort();
      for (const { timer } of registrations.values()) clearTimeout(timer);
      await Promise.allSettled([...chatWork.values()].map(({ last }) => last));
    },

    share: (params, accountId, signal) => {
      const share: RunningShare = {
        accountId,
        makesPage: params.preserveExistingOwner !== true,
        stops: new Set(),
        mayHavePage: false,
      };
      const { shares } = workOf(params);
      shares.add(share);
      return afterEarlierWork(params, async () => {
        await loaded;
        await rejectIfStopped(share);
        const result = await publish(
          params,
          share,
          AbortSignal.any([signal, closing.signal]),
        );
        if (await wasStopped(share)) throw stopped(result.status === 'shared');
        return result;
      }).finally(() => shares.delete(share));
    },

    stop: (chat, accountId, unshare) => {
      const running = [...workOf(chat).shares].filter(
        (share) => share.accountId === accountId,
      );
      const take = async (): Promise<boolean> => {
        await loaded;
        const { unshared } = await unshare();
        const key = accountKey(chat, accountId);
        const held = registrations.get(key);
        if (held) {
          held.stopped = true;
          await forget(key, held);
        }
        return unshared;
      };
      const first = take();
      let startRepeat: () => void = () => undefined;
      const repeated = new Promise<void>((resolve) => {
        startRepeat = resolve;
      }).then(async () => {
        const unshared = await first;
        return { unshared: (await take()) || unshared };
      });
      const afterShares = afterEarlierWork(chat, async () => {
        const unshared = await first;
        if (
          !running.some(
            ({ makesPage, mayHavePage }) => makesPage && mayHavePage,
          )
        )
          return { unshared };
        startRepeat();
        return repeated;
      });
      const done = running.some(({ makesPage }) => makesPage)
        ? Promise.race([repeated, afterShares])
        : first.then((unshared) => ({ unshared }));
      void Promise.allSettled([afterShares, repeated]);
      const finish = (): Promise<unknown> => {
        startRepeat();
        return done;
      };
      const stop = first.then(
        () => finish,
        () => undefined,
      );
      for (const { stops } of running) stops.add(stop);
      return done;
    },
  };
}
