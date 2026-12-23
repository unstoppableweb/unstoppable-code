import { randomUUID } from 'node:crypto';
import type {
  WorkspaceRemovalHostParams,
  WorkspaceRemovalHostResult,
  WorkspaceRemovalReply,
  WorkspaceRemovalTarget,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isDaemonDesktopPeerLifecycleCaller } from '../workspace/lifecycle-commands';

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop removal session is unavailable.',
    retry: { kind: 'never' },
  });
}

function lease(context: CanopyHandlerContext): string {
  if (
    !context.lease ||
    !isDaemonDesktopPeerLifecycleCaller(context) ||
    !context.caller.grants.includes('core.worktree.discard.execute')
  )
    throw canopyPermissionDeniedError();
  if (context.signal.aborted) throw unavailable();
  return context.lease.leaseId;
}

type Step = WorkspaceRemovalReply['step'];
type RunStep = (step: Step) => Promise<WorkspaceRemovalReply>;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

interface Session {
  readonly id: string;
  readonly leaseId: string;
  readonly target: WorkspaceRemovalTarget;
  readonly timer: ReturnType<typeof setTimeout>;
  next: Deferred<WorkspaceRemovalHostResult>;
  pending?: {
    delivered: boolean;
    step: Step;
    answer: Deferred<WorkspaceRemovalReply | null>;
  };
  claimed: boolean;
  waiting: boolean;
}

// One command and one outstanding step per session. A session is addressed
// only by the lease that opened it. Neither the command nor the host can
// replay a step, attach after a reconnect, or ask for an arbitrary effect.
export class RemovalHostSessions {
  private readonly sessions = new Map<string, Session>();

  private close(session: Session): void {
    clearTimeout(session.timer);
    this.sessions.delete(session.id);
    session.next.resolve({ kind: 'done' });
    session.pending?.answer.resolve(null);
  }

  async exchange(
    { request }: WorkspaceRemovalHostParams,
    context: CanopyHandlerContext,
  ): Promise<WorkspaceRemovalHostResult> {
    const leaseId = lease(context);
    if (request.kind === 'open') {
      const { target } = request;
      if (
        this.sessions.size >= 64 ||
        [...this.sessions.values()].some(
          (entry) => entry.leaseId === leaseId && matches(entry.target, target),
        )
      )
        throw unavailable();
      const id = randomUUID();
      const timer = setTimeout(() => this.close(session), 30 * 60_000);
      timer.unref();
      const session: Session = {
        id,
        leaseId,
        target,
        timer,
        next: deferred<WorkspaceRemovalHostResult>(),
        waiting: false,
        claimed: false,
      };
      this.sessions.set(id, session);
      return { kind: 'opened', sessionId: id };
    }
    const session = this.sessions.get(request.sessionId);
    if (!session || session.leaseId !== leaseId) throw unavailable();
    if (request.kind === 'close') {
      this.close(session);
      return { kind: 'done' };
    }
    if (session.waiting) throw unavailable();
    if (request.reply) {
      if (
        !session.pending?.delivered ||
        session.pending.step !== request.reply.step
      )
        throw unavailable();
      session.pending.answer.resolve(request.reply);
      delete session.pending;
    } else if (session.pending?.delivered) {
      throw unavailable();
    }
    const abort = (): void => this.close(session);
    context.signal.addEventListener('abort', abort, { once: true });
    session.waiting = true;
    try {
      const instruction = await session.next.promise;
      if (session.pending) session.pending.delivered = true;
      session.next = deferred<WorkspaceRemovalHostResult>();
      return instruction;
    } finally {
      session.waiting = false;
      context.signal.removeEventListener('abort', abort);
    }
  }

  async run<T>(
    context: CanopyHandlerContext,
    binding: Binding,
    work: (target: WorkspaceRemovalTarget, step: RunStep) => Promise<T>,
  ): Promise<T> {
    const leaseId = lease(context);
    const session = [...this.sessions.values()].find(
      (entry) => entry.leaseId === leaseId && matches(entry.target, binding),
    );
    if (!session || session.claimed) throw unavailable();
    session.claimed = true;
    const abort = (): void => this.close(session);
    context.signal.addEventListener('abort', abort, { once: true });
    try {
      return await work(session.target, async (step) => {
        if (!this.sessions.has(session.id) || session.pending)
          throw unavailable();
        context.markDispatched?.();
        const answer = deferred<WorkspaceRemovalReply | null>();
        session.pending = { delivered: false, step, answer };
        session.next.resolve({ kind: step });
        const reply = await answer.promise;
        if (!reply) throw unavailable();
        return reply;
      });
    } finally {
      context.signal.removeEventListener('abort', abort);
      this.close(session);
    }
  }
}

type Binding =
  | Extract<WorkspaceRemovalTarget, { kind: 'discard' }>
  | Omit<
      Extract<WorkspaceRemovalTarget, { kind: 'delete' }>,
      'userDeletion' | 'projectKind'
    >;

function matches(target: WorkspaceRemovalTarget, binding: Binding): boolean {
  if (target.workspaceId !== binding.workspaceId) return false;
  if (target.kind === 'delete')
    return (
      binding.kind === 'delete' &&
      target.key === binding.key &&
      target.expectedRevision === binding.expectedRevision
    );
  return (
    binding.kind === 'discard' &&
    target.worktreeId === binding.worktreeId &&
    target.confirmation === binding.confirmation &&
    target.retainedArchives === binding.retainedArchives
  );
}
