import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  DICTATION_AUDIO_MAX_BYTES,
  type CanopyErrorPayload,
  type DICTATION_SESSION_INSTRUCTION_DEFINITIONS,
  type DICTATION_SESSION_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { VoiceEventPayload } from '@canopy/desktop-shared/types';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { acquireSpeechSession } from './daemon-speech-models-route';

const EVENTS = 'core.dictation.session.events';
const AUDIO = 'core.dictation.session.audio';
const FINISH = 'core.dictation.session.finish';
const MAX_WAITING_AUDIO_BYTES = 60 * 32_000;

const SERVICE_UNAVAILABLE =
  "The app's background service is unavailable, so dictation can't start. Try again in a moment.";
const SERVICE_LOST =
  "The app's background service stopped, so dictation ended. Try again.";
const ENGINE_STOPPED = 'The speech engine stopped. Try again.';
const ENGINE_FAILED = "The speech engine couldn't start. Try again.";
const FELL_BEHIND = "Dictation couldn't keep up, so it ended. Try again.";

type DictationClient = CanopyClient<
  Record<never, never>,
  typeof DICTATION_SESSION_INSTRUCTION_DEFINITIONS,
  typeof DICTATION_SESSION_STREAM_DEFINITIONS
>;

export interface DaemonDictationClient {
  readonly instruction: DictationClient['instruction'];
  readonly openStream: DictationClient['openStream'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<DictationClient['manifest'], 'has'>;
}

export interface DaemonDictationOptions {
  readonly session: () => Promise<DaemonDictationClient>;
  readonly emit: (event: VoiceEventPayload) => void;
}

interface Take {
  readonly sessionId: string;
  client: DaemonDictationClient | null;
  close: () => void;
  ended: boolean;
  stopping: boolean;
  sending: boolean;
  waiting: Buffer[];
  waitingBytes: number;
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyOperationError ||
    error instanceof CanopyClientError
    ? error.payload
    : null;
}

function failureCode(error: unknown): string {
  const payload = payloadOf(error);
  return (
    payload?.code ??
    payload?.kind ??
    daemonUnreachableReason(error) ??
    'unavailable'
  );
}

function messageOf(error: unknown): string {
  const payload = payloadOf(error);
  return payload?.code?.startsWith('core.dictation.')
    ? payload.message
    : SERVICE_UNAVAILABLE;
}

export class DaemonDictation {
  private readonly takes = new Map<string, Take>();

  constructor(private readonly options: DaemonDictationOptions) {}

  async start(sessionId: string): Promise<void> {
    if ([...this.takes.values()].some((take) => !take.stopping))
      throw new Error('Voice session already active');
    const take: Take = {
      sessionId,
      client: null,
      close: () => undefined,
      ended: false,
      stopping: false,
      sending: false,
      waiting: [],
      waitingBytes: 0,
    };
    this.takes.set(sessionId, take);
    try {
      const client = await this.options.session();
      if (take.ended) return;
      if (
        !client.manifest.has('streams', EVENTS) ||
        !client.manifest.has('operations', AUDIO)
      )
        throw new Error(SERVICE_UNAVAILABLE);
      await this.open(take, client);
    } catch (error) {
      if (take.ended) return;
      this.end(take);
      logMainProcessWarn('Dictation did not start', {
        reason: failureCode(error),
      });
      throw new Error(messageOf(error));
    }
    this.pump(take);
  }

  pushAudio(sessionId: string, pcm: Buffer): void {
    const take = this.takes.get(sessionId);
    if (!take || take.stopping || pcm.length === 0) return;
    if (take.waitingBytes + pcm.length > MAX_WAITING_AUDIO_BYTES) {
      this.fail(take, FELL_BEHIND);
      return;
    }
    take.waiting.push(pcm);
    take.waitingBytes += pcm.length;
    this.pump(take);
  }

  stop(sessionId: string): void {
    const take = this.takes.get(sessionId);
    if (!take || take.stopping) return;
    take.stopping = true;
    this.pump(take);
  }

  cancel(sessionId: string): void {
    const take = this.takes.get(sessionId);
    if (take) this.end(take);
  }

  shutdown(): void {
    for (const take of [...this.takes.values()]) this.end(take);
  }

  private async open(take: Take, client: DaemonDictationClient): Promise<void> {
    const { sessionId } = take;
    const handle = await client.openStream(EVENTS, {
      sessionId,
      cursor: null,
    });
    if (take.ended) {
      handle.close();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      let started = false;
      let finished = false;
      const lost = (): void => {
        if (started) this.fail(take, SERVICE_LOST);
        else reject(new Error(SERVICE_UNAVAILABLE));
      };
      const unsubscribe = handle.onFrame((frame) => {
        if (take.ended) return;
        if (frame.kind === 'end') {
          if (!started)
            reject(
              frame.error
                ? new CanopyOperationError(frame.error)
                : new Error(SERVICE_UNAVAILABLE),
            );
          else if (finished) {
            this.end(take);
            this.options.emit({ type: 'stopped', sessionId });
          } else this.fail(take, SERVICE_LOST);
          return;
        }
        const { item } = frame;
        if (item.kind === 'started') {
          started = true;
          take.client = client;
          resolve();
        } else if (item.kind === 'failed')
          this.fail(
            take,
            item.reason === 'engine_failed' ? ENGINE_FAILED : ENGINE_STOPPED,
          );
        else {
          if (item.kind === 'final') finished = true;
          if (item.kind === 'final' || !take.stopping)
            this.options.emit({ type: item.kind, sessionId, text: item.text });
        }
      });
      client.signal.addEventListener('abort', lost, { once: true });
      take.close = (): void => {
        client.signal.removeEventListener('abort', lost);
        unsubscribe();
        handle.close();
        resolve();
      };
      if (client.signal.aborted) lost();
    });
  }

  private pump(take: Take): void {
    const { client, sessionId } = take;
    if (!client || take.ended || take.sending) return;
    const pcm = this.nextAudio(take);
    if (pcm === null && !take.stopping) return;
    take.sending = true;
    const sent =
      pcm === null
        ? client.instruction(FINISH, { sessionId })
        : client.instruction(AUDIO, {
            sessionId,
            pcm16: pcm.toString('base64'),
          });
    sent.then(
      () => {
        if (pcm === null) return;
        take.sending = false;
        this.pump(take);
      },
      () => {
        if (take.ended) return;
        logMainProcessWarn('Dictation lost the background service', {
          operation: pcm === null ? FINISH : AUDIO,
        });
        this.fail(take, SERVICE_LOST);
      },
    );
  }

  private nextAudio(take: Take): Buffer | null {
    if (take.waitingBytes === 0) return null;
    const all = Buffer.concat(take.waiting);
    const piece = all.subarray(0, DICTATION_AUDIO_MAX_BYTES);
    const rest = all.subarray(piece.length);
    take.waiting = rest.length > 0 ? [rest] : [];
    take.waitingBytes = rest.length;
    return piece;
  }

  private fail(take: Take, message: string): void {
    if (take.ended) return;
    this.end(take);
    this.options.emit({ type: 'error', sessionId: take.sessionId, message });
  }

  private end(take: Take): void {
    if (take.ended) return;
    take.ended = true;
    take.waiting = [];
    take.waitingBytes = 0;
    this.takes.delete(take.sessionId);
    take.close();
  }
}

export function createDaemonDictation(
  emit: DaemonDictationOptions['emit'],
): DaemonDictation {
  return new DaemonDictation({
    session: () => acquireSpeechSession(EVENTS),
    emit,
  });
}
