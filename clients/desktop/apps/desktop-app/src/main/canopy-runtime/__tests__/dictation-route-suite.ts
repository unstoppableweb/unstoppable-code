import { utilityProcess } from 'electron';
import { type CanopyOperationError } from '@canopy/core-runtime';
import {
  DICTATION_SESSION_INSTRUCTION_DEFINITIONS,
  DICTATION_SESSION_STREAM_DEFINITIONS,
  type DictationSessionEvent,
} from '@canopy/protocol/canopy-core';
import type { VoiceEventPayload } from '@canopy/desktop-shared/types';
import {
  DaemonDictation,
  type DaemonDictationClient,
} from '../../voice/daemon-dictation-route';
import { VoiceService } from '../../voice/service';

type Frame =
  | { kind: 'item'; item: DictationSessionEvent }
  | {
      kind: 'end';
      error: ConstructorParameters<typeof CanopyOperationError>[0] | null;
    };

interface Service {
  readonly client: DaemonDictationClient;
  readonly sent: string[];
  readonly connection: AbortController;
  closed: boolean;
  readonly say: (frame: Frame) => void;
  readonly answer: () => void;
}

function startedService(first: Frame): Service {
  const sent: string[] = [];
  const waiting: (() => void)[] = [];
  const connection = new AbortController();
  let listener: (frame: Frame) => void = () => undefined;
  const service: Service = {
    sent,
    connection,
    closed: false,
    say: (frame) => listener(frame),
    answer: () => waiting.shift()?.(),
    client: {
      signal: connection.signal,
      manifest: { has: () => true },
      openStream: (
        operation: keyof typeof DICTATION_SESSION_STREAM_DEFINITIONS,
        params: unknown,
      ) => {
        DICTATION_SESSION_STREAM_DEFINITIONS[operation].params.parse(params);
        return Promise.resolve({
          onFrame: (next: (frame: Frame) => void) => {
            listener = next;
            setImmediate(() => listener(first));
            return () => {
              listener = (): void => undefined;
            };
          },
          close: () => {
            service.closed = true;
          },
        });
      },
      instruction: (
        operation: keyof typeof DICTATION_SESSION_INSTRUCTION_DEFINITIONS,
        params: { pcm16?: string },
      ) => {
        DICTATION_SESSION_INSTRUCTION_DEFINITIONS[operation].params.parse(
          params,
        );
        sent.push(
          params.pcm16 === undefined
            ? operation.slice(operation.lastIndexOf('.') + 1)
            : Buffer.from(params.pcm16, 'base64').toString('utf8'),
        );
        return new Promise((resolve) => waiting.push(() => resolve({})));
      },
    } as unknown as DaemonDictationClient,
  };
  return service;
}

const STARTED: Frame = { kind: 'item', item: { kind: 'started' } };
const settled = (): Promise<void> =>
  new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

export function registerDictationRouteSuite(): void {
  describe('Dictation through the background service', () => {
    function dictate(first: Frame = STARTED): {
      service: Service;
      voice: VoiceService;
      events: VoiceEventPayload[];
    } {
      const service = startedService(first);
      const voice = new VoiceService(
        (emit): DaemonDictation =>
          new DaemonDictation({
            session: () => Promise.resolve(service.client),
            emit,
          }),
      );
      const events: VoiceEventPayload[] = [];
      voice.onEvent((event) => events.push(event));
      return { service, voice, events };
    }

    it('sends the audio in order, then asks for the text, with no speech process of its own', async () => {
      const fork = jest.spyOn(utilityProcess, 'fork');
      const { service, voice, events } = dictate();
      await voice.start('take-1');

      for (const piece of ['one ', 'two ', 'three'])
        voice.pushAudio('take-1', Buffer.from(piece));
      voice.stop('take-1');
      for (let answers = 0; answers < 3; answers += 1) {
        service.answer();
        await settled();
      }
      service.say({ kind: 'item', item: { kind: 'final', text: 'Hi.' } });
      service.say({ kind: 'end', error: null });

      expect(service.sent).toEqual(['one ', 'two three', 'finish']);
      expect(events).toEqual([
        { type: 'final', sessionId: 'take-1', text: 'Hi.' },
        { type: 'stopped', sessionId: 'take-1' },
      ]);
      expect(service.closed).toBe(true);
      expect(fork).not.toHaveBeenCalled();
      fork.mockRestore();
    });

    it.each<[string, (service: Service) => void, RegExp]>([
      [
        'the connection is lost',
        ({ connection }): void => connection.abort(),
        /background service stopped/,
      ],
      [
        'the speech engine stops',
        ({ say }): void =>
          say({
            kind: 'item',
            item: { kind: 'failed', reason: 'engine_stopped' },
          }),
        /speech engine stopped/,
      ],
      [
        'the service ends the take early',
        ({ say }): void => say({ kind: 'end', error: null }),
        /background service stopped/,
      ],
    ])('tells the person when %s', async (_name, breakIt, message) => {
      const { service, voice, events } = dictate();
      await voice.start('take-1');

      breakIt(service);

      expect(events).toEqual([
        {
          type: 'error',
          sessionId: 'take-1',
          message: expect.stringMatching(message) as string,
        },
      ]);
      expect(service.closed).toBe(true);
    });

    it('closes the take when the window or the person cancels it', async () => {
      const { service, voice, events } = dictate();
      await voice.start('take-1');

      voice.cancel('take-1');
      voice.pushAudio('take-1', Buffer.from('late'));

      expect(service.closed).toBe(true);
      expect(service.sent).toEqual([]);
      expect(events).toEqual([]);
    });

    it('gives the reason when the service refuses to start', async () => {
      const { voice } = dictate({
        kind: 'end',
        error: {
          kind: 'failed_precondition',
          code: 'core.dictation.modelMissing',
          message: 'Download the speech model to use dictation.',
          retry: { kind: 'never' },
        },
      });

      await expect(voice.start('take-1')).rejects.toThrow(
        'Download the speech model to use dictation.',
      );
    });
  });
}
