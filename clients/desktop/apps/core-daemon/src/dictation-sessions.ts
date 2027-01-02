import {
  CanopyOperationError,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyDispatcherStreamHandlerMap,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  DictationStartError,
  DictationTakes,
  isDictationWorkerEvent,
  type AsrModelFiles,
  type DictationTakeEvent,
  type DictationWorker,
  type DictationWorkerCommand,
  type DictationWorkerEvent,
  type ForkedDictationWorker,
} from '@canopy/core-runtime/node/dictation-session';
import type {
  ExecutionHostBudget,
  ExecutionHostPort,
} from '@canopy/core-platform/execution-host';
import { DAEMON_DICTATION_HOST_ENTRY } from '@canopy/core-platform/execution-host/daemon-payload';
import type {
  CanopyErrorKind,
  DICTATION_SESSION_ERROR_CODES,
  DICTATION_SESSION_INSTRUCTION_DEFINITIONS,
  DICTATION_SESSION_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

const DICTATION_HOST_BUDGET: ExecutionHostBudget = {
  heapMb: 1024,
  rssMb: 4096,
};
const READY_TIMEOUT_MS = 90_000;
const REMOTE_PRINCIPAL_PREFIX = 'remote-device:';

type SessionErrorCode = (typeof DICTATION_SESSION_ERROR_CODES)[number];
type StreamHandlers = CanopyDispatcherStreamHandlerMap<
  typeof DICTATION_SESSION_STREAM_DEFINITIONS
>;
type EventSink = Parameters<StreamHandlers['core.dictation.session.events']>[2];

export interface DaemonDictationHosts {
  readonly hosts: Pick<ExecutionHostPort, 'launch'>;
  readonly shutdown: () => Promise<void>;
}

export interface DaemonDictationSessions {
  readonly instructions: CanopyDispatcherInstructionHandlerMap<
    typeof DICTATION_SESSION_INSTRUCTION_DEFINITIONS
  >;
  readonly streams: StreamHandlers;
  shutdown(): Promise<void>;
}

interface Session {
  readonly clientInstanceId: string;
  readonly sink: EventSink;
}

function refusal(
  kind: CanopyErrorKind,
  code: SessionErrorCode,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

function startRefusal(error: unknown): CanopyOperationError {
  const reason = error instanceof DictationStartError ? error.reason : null;
  if (reason === 'active')
    return refusal(
      'conflict',
      'core.dictation.sessionActive',
      'Dictation is already running.',
    );
  if (reason === 'model_missing')
    return refusal(
      'failed_precondition',
      'core.dictation.modelMissing',
      'Download the speech model to use dictation.',
    );
  return refusal(
    'unavailable',
    'core.dictation.engineFailed',
    "The speech engine couldn't start. Try again.",
  );
}

export function launchDictationWorker(
  hosts: Pick<ExecutionHostPort, 'launch'>,
  asr: AsrModelFiles,
): ForkedDictationWorker {
  const host = hosts.launch({
    entry: DAEMON_DICTATION_HOST_ENTRY,
    serviceName: 'dictation',
    budget: DICTATION_HOST_BUDGET,
  });
  const listeners = new Set<(event: DictationWorkerEvent) => void>();
  const exitListeners = new Set<() => void>();
  let exited = false;
  host.on('message', (message) => {
    if (!isDictationWorkerEvent(message)) return;
    for (const listener of listeners) listener(message);
  });
  host.once('exit', () => {
    exited = true;
    for (const listener of exitListeners) listener();
  });
  const kill = (): void => {
    if (exited) return;
    if (!host.kill()) host.once('spawn', () => host.kill());
  };
  const worker: DictationWorker = {
    post(command: DictationWorkerCommand) {
      if (exited) return;
      try {
        host.postMessage(command);
      } catch {
        kill();
      }
    },
    onEvent(listener) {
      listeners.add(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
    },
    kill,
  };
  worker.post({ type: 'init', asr });
  const ready = new Promise<void>((resolve, reject) => {
    const settle = (event: DictationWorkerEvent): void => {
      if (event.type !== 'ready' && event.type !== 'error') return;
      clearTimeout(timer);
      listeners.delete(settle);
      if (event.type === 'ready') {
        resolve();
        return;
      }
      kill();
      reject(new Error(`The dictation worker failed: ${event.code}`));
    };
    const timer = setTimeout(() => {
      kill();
      reject(new Error('The dictation worker did not start.'));
    }, READY_TIMEOUT_MS);
    listeners.add(settle);
    worker.onExit(() => {
      clearTimeout(timer);
      reject(new Error('The dictation worker exited.'));
    });
  });
  return { worker, ready };
}

export function createDaemonDictationSessions(options: {
  readonly resolveModel: () => Promise<AsrModelFiles | null>;
  readonly worker?: DaemonDictationHosts;
}): DaemonDictationSessions {
  const { worker } = options;
  const sessions = new Map<string, Session>();

  const deliver = (event: DictationTakeEvent): void => {
    const session = sessions.get(event.sessionId);
    if (!session) return;
    if (event.type === 'interim') {
      session.sink.emit({ kind: 'interim', text: event.text });
      return;
    }
    if (event.type === 'final') {
      session.sink.emit({ kind: 'final', text: event.text });
      return;
    }
    sessions.delete(event.sessionId);
    if (event.type === 'error')
      session.sink.emit({ kind: 'failed', reason: event.reason });
    session.sink.end('completed');
  };

  const takes =
    worker === undefined
      ? null
      : new DictationTakes({
          resolveModel: options.resolveModel,
          fork: (asr): ForkedDictationWorker =>
            launchDictationWorker(worker.hosts, asr),
          emit: deliver,
        });

  const available = (context: CanopyHandlerContext): DictationTakes => {
    if (context.caller.principalId.startsWith(REMOTE_PRINCIPAL_PREFIX))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only someone at this computer can use its dictation.',
        retry: { kind: 'never' },
      });
    if (takes === null)
      throw refusal(
        'capability_unavailable',
        'core.dictation.unavailable',
        'Dictation is unavailable on this computer.',
      );
    return takes;
  };

  const owned = (sessionId: string, context: CanopyHandlerContext): void => {
    const session = sessions.get(sessionId);
    if (session?.clientInstanceId !== context.caller.clientInstanceId)
      throw refusal(
        'not_found',
        'core.dictation.sessionNotFound',
        'This dictation has ended.',
      );
  };

  return {
    streams: {
      'core.dictation.session.events': async ({ sessionId }, context, sink) => {
        const running = available(context);
        if (sessions.has(sessionId))
          throw startRefusal(new DictationStartError('active'));
        const session: Session = {
          clientInstanceId: context.caller.clientInstanceId,
          sink,
        };
        sessions.set(sessionId, session);
        const cancel = (): void => {
          if (sessions.get(sessionId) !== session) return;
          sessions.delete(sessionId);
          running.cancel(sessionId);
        };
        context.signal.addEventListener('abort', cancel, { once: true });
        try {
          await running.start(sessionId);
        } catch (error) {
          if (sessions.get(sessionId) === session) sessions.delete(sessionId);
          throw startRefusal(error);
        }
        if (sessions.get(sessionId) === session) sink.emit({ kind: 'started' });
        return () => {
          context.signal.removeEventListener('abort', cancel);
          cancel();
        };
      },
    },
    instructions: {
      'core.dictation.session.audio': ({ sessionId, pcm16 }, context) => {
        const running = available(context);
        owned(sessionId, context);
        running.pushAudio(sessionId, Buffer.from(pcm16, 'base64'));
        return {};
      },
      'core.dictation.session.finish': ({ sessionId }, context) => {
        const running = available(context);
        owned(sessionId, context);
        running.stop(sessionId);
        return {};
      },
    },
    async shutdown() {
      takes?.shutdown();
      for (const [sessionId, { sink }] of sessions) {
        sessions.delete(sessionId);
        sink.emit({ kind: 'failed', reason: 'engine_stopped' });
        sink.end('completed');
      }
      await worker?.shutdown();
    },
  };
}
