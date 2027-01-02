import {
  isDictationWorkerCommand,
  MAX_TRANSCRIPT,
  type DictationWorkerCommand,
  type AsrModelFiles,
  type DictationWorkerEvent,
} from '@canopy/core-runtime/node/dictation-session';
import {
  loadMoonshineDictation,
  type DictationRecognizer,
} from './moonshine-asr';

const MAX_WAITING_AUDIO_FRAMES = 3_000;

export interface DictationWorkerChannel {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
}

function send(
  channel: DictationWorkerChannel,
  event: DictationWorkerEvent,
): void {
  channel.postMessage(event);
}

export async function runDictation(
  channel: DictationWorkerChannel,
  files: AsrModelFiles,
): Promise<void> {
  let recognizer: DictationRecognizer | null = null;
  const waiting: DictationWorkerCommand[] = [];
  let waitingAudio = 0;
  let take: number | null = null;

  const handle = (
    engine: DictationRecognizer,
    command: DictationWorkerCommand,
  ): void => {
    switch (command.type) {
      case 'take':
        take = command.take;
        engine.begin();
        return;
      case 'audio':
        if (command.take === take) engine.accept(command.samples);
        return;
      case 'finish': {
        if (command.take !== take) return;
        const text = engine.finish().slice(0, MAX_TRANSCRIPT);
        take = null;
        send(channel, {
          type: 'transcript',
          take: command.take,
          text,
          final: true,
        });
        return;
      }
      case 'discard':
        if (command.take !== take) return;
        take = null;
        engine.discard();
        return;
      default:
        return;
    }
  };

  const apply = (command: DictationWorkerCommand): void => {
    if (!recognizer) {
      if (command.type === 'discard') {
        const kept = waiting.filter(
          (queued) => !('take' in queued) || queued.take !== command.take,
        );
        waiting.splice(0, waiting.length, ...kept);
        waitingAudio = kept.filter(({ type }) => type === 'audio').length;
        return;
      }
      if (command.type === 'audio' && ++waitingAudio > MAX_WAITING_AUDIO_FRAMES)
        return;
      waiting.push(command);
      return;
    }
    try {
      handle(recognizer, command);
    } catch {
      const failed = take;
      take = null;
      try {
        recognizer.discard();
      } catch {}
      if (failed !== null)
        send(channel, {
          type: 'error',
          code: 'transcription_failed',
          take: failed,
        });
    }
  };

  channel.on('message', ({ data }: { data: unknown }) => {
    if (isDictationWorkerCommand(data)) apply(data);
  });
  recognizer = await loadMoonshineDictation(files, (text) => {
    if (take !== null && text.length <= MAX_TRANSCRIPT)
      send(channel, { type: 'transcript', take, text, final: false });
  });
  send(channel, { type: 'ready' });
  for (const command of waiting.splice(0)) apply(command);
}

export function serveDictation(channel: DictationWorkerChannel): void {
  let started = false;
  channel.on('message', ({ data }) => {
    if (started) return;
    started = true;
    if (!isDictationWorkerCommand(data) || data.type !== 'init') {
      send(channel, { type: 'error', code: 'bad_init' });
      return;
    }
    runDictation(channel, data.asr).catch(() => {
      send(channel, { type: 'error', code: 'model_load_failed' });
    });
  });
}
