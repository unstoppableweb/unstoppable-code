import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { openDaemonChatSession } from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const OPERATION = 'core.chat.tabs.forkWorktree';

export interface ChatWorktreeForkRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction'> & {
      readonly signal?: AbortSignal;
    }
  >;
}

export const defaultSession = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-scope', ['core.chat.host']);

export const SETTLE_DEADLINE_MS = 15_000;
const SETTLE_RETRY_MS = 500;

const CONNECTION_FAILURE_KINDS: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline_exceeded',
  'cancelled',
  'internal',
]);

const pastDeadline = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'deadline_exceeded',
    message: 'The background service did not answer in time.',
    retry: { kind: 'never' },
  });

function beforeDeadline<T>(
  deadline: AbortSignal,
  work: Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const cut = (): void => reject(pastDeadline());
    if (deadline.aborted) cut();
    deadline.addEventListener('abort', cut, { once: true });
    const done = (): void => deadline.removeEventListener('abort', cut);
    work.then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

const pause = (deadline: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const wake = (): void => {
      clearTimeout(timer);
      deadline.removeEventListener('abort', wake);
      resolve();
    };
    const timer = setTimeout(wake, SETTLE_RETRY_MS);
    deadline.addEventListener('abort', wake, { once: true });
  });

type OpenForkSession = NonNullable<ChatWorktreeForkRouteOptions['session']>;
type ForkSession = Awaited<ReturnType<OpenForkSession>>;

type SettleCall = <T>(
  call: (options: ChatWorktreeForkRouteOptions) => Promise<T>,
) => Promise<T>;

export function settleCalls(
  options: ChatWorktreeForkRouteOptions,
  deadline: AbortSignal,
): SettleCall {
  const openSession: OpenForkSession = options.session ?? defaultSession;
  return async (call) => {
    let faulted = false;
    for (;;) {
      if (deadline.aborted) throw pastDeadline();
      const attempt = { unanswered: false };
      const session = async (): Promise<ForkSession> => {
        attempt.unanswered = true;
        const client = await openSession();
        if (deadline.aborted) throw pastDeadline();
        const send = client.instruction.bind(client) as unknown as (
          ...args: unknown[]
        ) => Promise<unknown>;
        const instruction = async (...args: unknown[]): Promise<unknown> => {
          try {
            const answer = await send(...args);
            attempt.unanswered = false;
            return answer;
          } catch (error) {
            attempt.unanswered =
              client.signal?.aborted === true ||
              toCanopyClientError(error).payload.kind === 'unavailable';
            throw error;
          }
        };
        return {
          instruction: instruction as unknown as typeof client.instruction,
          ...(client.signal && { signal: client.signal }),
        };
      };
      try {
        return await beforeDeadline(deadline, call({ ...options, session }));
      } catch (error) {
        if (deadline.aborted) throw error;
        if (attempt.unanswered) {
          await pause(deadline);
          continue;
        }
        if (
          faulted ||
          !(
            error instanceof CanopyClientError ||
            error instanceof CanopyOperationError
          ) ||
          !CONNECTION_FAILURE_KINDS.has(error.payload.kind)
        )
          throw error;
        faulted = true;
      }
    }
  };
}

export const SOURCE_APPROVAL_CHANGED = 'core.chat.sourceApprovalChanged';
export const BRANCH_UNCHECKED = 'branch_approval_unchecked';

export const isUncheckedBranchRefusal = ({
  details,
}: CanopyOperationError['payload']): boolean =>
  typeof details === 'object' &&
  details !== null &&
  Reflect.get(details, 'reason') === BRANCH_UNCHECKED;
