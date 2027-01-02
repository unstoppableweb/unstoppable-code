import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  Stream as MoonshineStream,
  Transcriber as MoonshineTranscriber,
} from '@moonshine-ai/moonshine-wasm';
import {
  ASR_SAMPLE_RATE,
  type AsrModelFiles,
} from '@canopy/core-runtime/node/dictation-session';
import { loadMoonshine, readModelFiles } from './moonshine-runtime';
import { joinSegments, SEGMENT_JOIN_PLATFORMS } from './segment-joiner';

const LANGUAGE = 'en';
const COMPLETE_GAP_SECONDS = 1;
const FALLBACK_GAP_SECONDS = 1.5;
const UNFINISHED_GAP_SECONDS = 2;

const LEADING_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'because',
  'but',
  'if',
  'into',
  'my',
  'of',
  'or',
  'our',
  'than',
  'the',
  'their',
  'to',
  'uh',
  'um',
  'with',
  'your',
]);

export function turnGapSeconds(line: string): number {
  const text = line.trim().replace(/["'”’)\]]+$/u, '');
  if (/(\.\.\.|…|[,;:\-–—])$/u.test(text)) return UNFINISHED_GAP_SECONDS;
  if (/[?!]$/u.test(text)) return COMPLETE_GAP_SECONDS;
  const lastWord = /([\p{L}'’]+)\.?$/u.exec(text)?.[1]?.toLowerCase();
  if (lastWord !== undefined && LEADING_WORDS.has(lastWord))
    return UNFINISHED_GAP_SECONDS;
  return text.endsWith('.') ? COMPLETE_GAP_SECONDS : FALLBACK_GAP_SECONDS;
}

export interface TurnEvents {
  partial(text: string): void;
  final(text: string): void;
}

export class TurnAssembler {
  private done: string[] = [];
  private current = '';
  private open = false;
  private quiet = 0;
  private gap = Number.POSITIVE_INFINITY;
  private lastPartial = '';

  constructor(
    private readonly gapSamples: (lastLine: string) => number,
    private readonly events: TurnEvents,
    private readonly join: (lines: readonly string[]) => string = (
      lines,
    ): string => lines.join(' '),
  ) {}

  lineStarted(): void {
    this.open = true;
    this.quiet = 0;
  }

  lineChanged(text: string): void {
    this.open = true;
    this.quiet = 0;
    this.current = text.trim();
    this.emitPartial();
  }

  lineCompleted(text: string): void {
    this.open = false;
    this.quiet = 0;
    this.current = '';
    const line = text.trim();
    if (line) {
      this.done.push(line);
      this.gap = this.gapSamples(line);
    }
    this.emitPartial();
  }

  advance(samples: number): void {
    if (this.open || this.done.length === 0) return;
    this.quiet += samples;
    if (this.quiet < this.gap) return;
    const turn = this.join(this.done);
    this.reset();
    this.events.final(turn);
  }

  text(): string {
    return this.join([...this.done, this.current].filter(Boolean));
  }

  reset(): void {
    this.done = [];
    this.current = '';
    this.open = false;
    this.quiet = 0;
    this.gap = Number.POSITIVE_INFINITY;
    this.lastPartial = '';
  }

  private emitPartial(): void {
    const text = this.text();
    if (!text || text === this.lastPartial) return;
    this.lastPartial = text;
    this.events.partial(text);
  }
}

export interface Recognizer {
  accept(samples: Float32Array): void;
  reset(): void;
}

const MODEL_ARCH = {
  tiny: 'TinyStreaming',
  small: 'SmallStreaming',
  medium: 'MediumStreaming',
} as const;

async function loadTranscriber(
  files: AsrModelFiles,
): Promise<MoonshineTranscriber> {
  const { loadMoonshineModule, Transcriber, ModelArch } = await loadMoonshine();
  const module = await loadMoonshineModule();
  const modelArch = ModelArch[MODEL_ARCH[files.model]];
  const modelFiles = await readModelFiles(
    files.root,
    module.sttDependencies(LANGUAGE, String(modelArch), false),
  );
  const transcriber = await Transcriber.load({
    files: modelFiles,
    modelArch,
    module,
  });
  modelFiles.clear();
  return transcriber;
}

export async function loadMoonshineRecognizer(
  files: AsrModelFiles,
  events: TurnEvents,
): Promise<Recognizer> {
  const transcriber = await loadTranscriber(files);
  const turns = new TurnAssembler(
    (line) => turnGapSeconds(line) * ASR_SAMPLE_RATE,
    events,
  );

  const open = (): MoonshineStream => {
    const stream = transcriber.createStream();
    stream.addListener({
      onLineStarted: () => turns.lineStarted(),
      onLineTextChanged: ({ line }) => turns.lineChanged(line.text),
      onLineCompleted: ({ line }) => turns.lineCompleted(line.text),
    });
    stream.start();
    return stream;
  };
  let stream = open();

  return {
    accept(samples) {
      stream.addAudio(samples, ASR_SAMPLE_RATE);
      stream.transcribe();
      turns.advance(samples.length);
    },
    reset() {
      stream.close();
      turns.reset();
      stream = open();
    },
  };
}

export interface DictationRecognizer {
  begin(): void;
  accept(samples: Float32Array): void;
  finish(): string;
  discard(): void;
}

export async function loadMoonshineDictation(
  files: AsrModelFiles,
  interim: (text: string) => void,
): Promise<DictationRecognizer> {
  const transcriber = await loadTranscriber(files);
  let take: { stream: MoonshineStream; lines: TurnAssembler } | null = null;

  const end = (): void => {
    take?.stream.close();
    take = null;
  };

  return {
    begin() {
      end();
      const lines = new TurnAssembler(
        () => Number.POSITIVE_INFINITY,
        { partial: interim, final: (): void => undefined },
        SEGMENT_JOIN_PLATFORMS.includes(hostPlatformOperatingSystem())
          ? joinSegments
          : undefined,
      );
      const stream = transcriber.createStream();
      stream.addListener({
        onLineStarted: () => lines.lineStarted(),
        onLineTextChanged: ({ line }) => lines.lineChanged(line.text),
        onLineCompleted: ({ line }) => lines.lineCompleted(line.text),
      });
      stream.start();
      take = { stream, lines };
    },
    accept(samples) {
      if (!take) return;
      take.stream.addAudio(samples, ASR_SAMPLE_RATE);
      take.stream.transcribe();
    },
    finish() {
      if (!take) return '';
      take.stream.stop();
      const text = take.lines.text();
      end();
      return text;
    },
    discard: end,
  };
}
