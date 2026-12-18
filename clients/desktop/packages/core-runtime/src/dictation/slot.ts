import type {
  DictationModelFailure,
  DictationModelState,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../runtime/errors';
import type { CanopyHandlerContext } from '../runtime/types';
import {
  SpeechModelInstallError,
  type CoreDictationHost,
  type SpeechModelInstallProgress,
  type StoredSpeechModel,
} from './ports';

/**
 * One model kind in the shared speech model store: the recognition model
 * (`core.dictation.*`) or the synthesis model (`core.voice.*`). A slot
 * installs, cancels and removes only its own kind's files, so removing the
 * voices never deletes the recognition model Linux dictation loads, and a
 * new recognition model never deletes the voices.
 */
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
  /** Whether a stored model id belongs to this slot, in any version. */
  readonly owns: (id: string) => boolean;
  readonly publicModel: (entry: Entry) => Model;
  /** The refusal for a host with no feature that needs this model now. */
  readonly unsupported: () => CanopyOperationError;
  /** The error code a build with no download location reports. */
  readonly sourceUnavailableCode: `core.${string}.${string}`;
  /** What the status says when the download location is missing. */
  readonly sourceUnavailableMessage: string;
}

export interface SpeechModelSlot<Model> {
  status(): Promise<SpeechModelSlotStatus<Model>>;
  /**
   * `user`: download unless installed or already downloading. `launch`:
   * download only to replace an older installed model of this kind.
   */
  install(
    trigger: 'user' | 'launch',
    context: CanopyHandlerContext,
  ): Promise<SpeechModelSlotStatus<Model>>;
  /** Stops the download; its partial files stay for the next install. */
  cancel(context: CanopyHandlerContext): Promise<SpeechModelSlotStatus<Model>>;
  /** Deletes every file of this kind, installed or partial. */
  remove(context: CanopyHandlerContext): Promise<SpeechModelSlotStatus<Model>>;
  /** Settles when no install is running. For shutdown and tests. */
  idle(): Promise<void>;
}

const REMOTE_PRINCIPAL_PREFIX = 'remote-device:';
const MESSAGE_LIMIT = 1_024;

/** What an install in progress reports. */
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
  // A download of hundreds of megabytes, or deleting the model, is for the
  // person at this computer to start. One exception is deliberate: a paired
  // phone that asks for a voice call while the models are missing makes the
  // desktop download them as Electron main's own caller, so a call works
  // without setup at the computer (CAN-8781). Settings → Voice shows that
  // download as it runs.
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Only someone at this computer can change its speech model.',
    retry: { kind: 'never' },
  });
}

/**
 * Core owns which model version a slot uses, when to download it, and which
 * copies to remove: an older model of the slot's kind is removed only after
 * its replacement verified. The host owns the files.
 */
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

  // Install, cancel and remove run one at a time, so two callers (the launch
  // check and a click, or two windows) can't both start a download, and a
  // removal can't race an install that is still deciding.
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
    // An install, cancel or removal that settles during the reads leaves an
    // answer from before it beside its newer revision (a model reported
    // missing just as it arrives), so read again until the slot holds still.
    // Only a running job bumps without settling, and it reports itself.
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

  /** Removes every file of this slot's kind except `keep`'s. */
  async function removeOthers(keep: string | null): Promise<void> {
    for (const id of await storedIds()) {
      if (id !== keep) await host.remove(id);
    }
  }

  /** Stops a running install and waits for it to settle. */
  async function stopJob(): Promise<void> {
    const running = job;
    if (!running) return;
    running.controller.abort();
    await running.done;
  }

  function start(): void {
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
          onProgress: (progress) => {
            current.progress = progress;
            bump();
          },
        });
        // Only now that the new model verified does an older one go.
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
    install: (trigger, context) => {
      refuseRemote(context);
      if (!host.supported()) throw options.unsupported();
      return serial(async () => {
        if (job) return status();
        if (await host.isInstalled(model)) return status();
        if (trigger === 'launch') {
          // First use waits for someone to ask. A launch only replaces an
          // older model that is verified and installed (not a partial
          // download), so an app update that changed the model fetches the
          // new one before the person next uses it.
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
        start();
        return status();
      });
    },
    cancel: (context) => {
      refuseRemote(context);
      if (!host.supported()) throw options.unsupported();
      // Stops the download only: its partial files stay for the next
      // install to resume, and an older model stays installed.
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
    idle: async () => {
      await job?.done;
    },
  };
}
