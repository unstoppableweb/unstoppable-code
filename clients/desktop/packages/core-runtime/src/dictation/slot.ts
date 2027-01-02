import type {
  DictationModelFailure,
  DictationModelState,
  SpeechModelProxy,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../runtime/errors';
import type { CanopyHandlerContext } from '../runtime/types';
import {
  SpeechModelInstallError,
  type CoreDictationHost,
  type SpeechModelInstallProgress,
  type StoredSpeechModel,
} from './ports';

export interface SpeechModelSlotStatus<Model> {
  readonly state: DictationModelState;
  readonly model: Model | null;
  readonly progress: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
  } | null;
  readonly failure: DictationModelFailure | null;
  readonly sourceConfigured: boolean;
  readonly extraFilesStored: boolean;
  readonly revision: number;
}

export interface SpeechModelSlotOptions<
  Entry extends StoredSpeechModel,
  Model,
> {
  readonly host: CoreDictationHost;
  readonly model: Entry;
  readonly owns: (id: string) => boolean;
  readonly publicModel: (entry: Entry) => Model;
  readonly unsupported: () => CanopyOperationError;
  readonly sourceUnavailableCode: `core.${string}.${string}`;
  readonly sourceUnavailableMessage: string;
}

export interface SpeechModelSlot<Model> {
  status(): Promise<SpeechModelSlotStatus<Model>>;
  install(
    trigger: 'user' | 'launch',
    context: CanopyHandlerContext,
    proxies?: readonly SpeechModelProxy[],
  ): Promise<SpeechModelSlotStatus<Model>>;
  cancel(context: CanopyHandlerContext): Promise<SpeechModelSlotStatus<Model>>;
  remove(context: CanopyHandlerContext): Promise<SpeechModelSlotStatus<Model>>;
  removeRetired(
    retired: readonly string[],
    context: CanopyHandlerContext,
  ): Promise<SpeechModelSlotStatus<Model>>;
  idle(): Promise<void>;
}

const REMOTE_PRINCIPAL_PREFIX = 'remote-device:';
const MESSAGE_LIMIT = 1_024;

type Job = {
  readonly controller: AbortController;
  done: Promise<void>;
  progress: SpeechModelInstallProgress;
};

function trimMessage(message: string): string {
  const trimmed = message.trim();
  return trimmed.length > 0
    ? trimmed.slice(0, MESSAGE_LIMIT)
    : 'Installing the speech model failed.';
}

function failureOf(error: unknown): DictationModelFailure {
  if (error instanceof SpeechModelInstallError) {
    return { code: error.code, message: trimMessage(error.message) };
  }
  const message = error instanceof Error ? error.message : '';
  return { code: 'storage', message: trimMessage(message) };
}

function refuseRemote(context: CanopyHandlerContext): void {
  if (!context.caller.principalId.startsWith(REMOTE_PRINCIPAL_PREFIX)) {
    return;
  }
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Only someone at this computer can change its speech model.',
    retry: { kind: 'never' },
  });
}

export function createSpeechModelSlot<Entry extends StoredSpeechModel, Model>(
  options: SpeechModelSlotOptions<Entry, Model>,
): SpeechModelSlot<Model> {
  const { host, model, owns } = options;
  let job: Job | null = null;
  let failure: DictationModelFailure | null = null;
  let revision = 0;

  const bump = (): void => {
    revision += 1;
  };

  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  }

  async function storedIds(): Promise<string[]> {
    return (await host.storedModelIds()).filter(owns);
  }

  async function status(): Promise<SpeechModelSlotStatus<Model>> {
    if (!host.supported()) {
      return {
        state: 'unsupported',
        model: null,
        progress: null,
        failure: null,
        sourceConfigured: false,
        extraFilesStored: false,
        revision,
      };
    }
    let seen: number;
    let installed: boolean;
    let stored: string[];
    do {
      seen = revision;
      installed = await host.isInstalled(model);
      stored = await storedIds();
    } while (!job && revision !== seen);
    const base = {
      model: options.publicModel(model),
      sourceConfigured: host.sourceConfigured(),
      extraFilesStored: stored.some((id) => id !== model.id || !installed),
      revision,
    };
    if (job) {
      return {
        ...base,
        state: job.progress.phase,
        progress: {
          receivedBytes: job.progress.receivedBytes,
          totalBytes: job.progress.totalBytes,
        },
        failure: null,
      };
    }
    if (installed) {
      return { ...base, state: 'installed', progress: null, failure: null };
    }
    if (failure) {
      return { ...base, state: 'failed', progress: null, failure };
    }
    return { ...base, state: 'notInstalled', progress: null, failure: null };
  }

  async function removeOthers(keep: string | null): Promise<void> {
    for (const id of await storedIds()) {
      if (id !== keep) await host.remove(id);
    }
  }

  async function stopJob(): Promise<void> {
    const running = job;
    if (!running) return;
    running.controller.abort();
    await running.done;
  }

  function start(proxies: readonly SpeechModelProxy[] | undefined): void {
    const current: Job = {
      controller: new AbortController(),
      progress: {
        phase: 'downloading',
        receivedBytes: 0,
        totalBytes: model.sizeBytes,
      },
      done: Promise.resolve(),
    };
    job = current;
    failure = null;
    bump();
    current.done = (async (): Promise<void> => {
      try {
        await host.install(model, {
          signal: current.controller.signal,
          ...(proxies && { proxies }),
          onProgress: (progress) => {
            current.progress = progress;
            bump();
          },
        });
        await removeOthers(model.id);
      } catch (error) {
        if (!current.controller.signal.aborted) failure = failureOf(error);
      } finally {
        if (job === current) job = null;
        bump();
      }
    })();
  }

  return {
    status,
    install: (trigger, context, proxies) => {
      refuseRemote(context);
      if (!host.supported()) throw options.unsupported();
      return serial(async () => {
        if (job) return status();
        if (await host.isInstalled(model)) return status();
        if (trigger === 'launch') {
          const installed = (await host.installedModelIds()).filter(owns);
          if (!installed.some((id) => id !== model.id)) return status();
        }
        if (!host.sourceConfigured()) {
          failure = {
            code: 'sourceUnavailable',
            message: options.sourceUnavailableMessage,
          };
          bump();
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: options.sourceUnavailableCode,
            message: failure.message,
            retry: { kind: 'never' },
          });
        }
        start(proxies);
        return status();
      });
    },
    cancel: (context) => {
      refuseRemote(context);
      if (!host.supported()) throw options.unsupported();
      return serial(async () => {
        await stopJob();
        return status();
      });
    },
    remove: (context) => {
      refuseRemote(context);
      if (!host.supported()) throw options.unsupported();
      return serial(async () => {
        await stopJob();
        await removeOthers(null);
        failure = null;
        bump();
        return status();
      });
    },
    removeRetired: (retired, context) => {
      refuseRemote(context);
      if (!host.supported()) throw options.unsupported();
      return serial(async () => {
        if (job) return status();
        const stored = await storedIds();
        const doomed = retired.filter(
          (id) => id !== model.id && stored.includes(id),
        );
        for (const id of doomed) await host.remove(id);
        if (doomed.length > 0) bump();
        return status();
      });
    },
    idle: async () => {
      await job?.done;
    },
  };
}
