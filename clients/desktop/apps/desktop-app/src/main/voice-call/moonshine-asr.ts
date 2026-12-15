/**
 * Streaming speech recognition with Moonshine Voice, for the speech worker:
 * a voice call's turns, and the composer's dictation takes (macOS and Linux).
 * Its streaming models punctuate and capitalize, and on everyday speech make
 * roughly half the mistakes of the small Zipformer this replaced. Model files
 * come from `AsrModelFiles.root`.
 *
 * Moonshine ends a line at a short pause, sometimes mid-sentence. A call's
 * turn is the lines that follow one another with no pause longer than
 * {@link turnGapSeconds} of the last one: {@link TurnAssembler} joins them,
 * so the person is not answered half way through a sentence. A dictation take is every
 * line from its start until its audio ends ({@link loadMoonshineDictation}).
 */
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  Stream as MoonshineStream,
  Transcriber as MoonshineTranscriber,
} from '@moonshine-ai/moonshine-wasm';
import type { AsrModelFiles } from './config';
import { loadMoonshine, readModelFiles } from './moonshine-runtime';
import { ASR_SAMPLE_RATE } from './speech-protocol';
import { joinSegments, SEGMENT_JOIN_PLATFORMS } from './segment-joiner';

const LANGUAGE = 'en';
/*
 * Quiet after the last line, with no new one, that ends the person's turn,
 * chosen by how that line ends ({@link turnGapSeconds}). It counts from the
 * end of Moonshine's line, which itself waits for a short pause.
 *
 * No silence length tells a pause to think from a finished turn: pauses
 * within a speaker's turn run longer than the gaps between speakers
 * (Heldner and Edlund, "Pauses, gaps and overlaps in conversations", 2010).
 * Moonshine punctuates, so its punctuation stands in for whether the words
 * sound finished. A flat 0.8 s answered people mid-sentence.
 */
/** The line ends a sentence: `.`, `?` or `!`. */
const COMPLETE_GAP_SECONDS = 1;
/** The line gives no sign either way, such as no punctuation at all. */
const FALLBACK_GAP_SECONDS = 1.5;
/** The line stops mid-thought: a comma, colon, dash, ellipsis or a word that leads on. */
const UNFINISHED_GAP_SECONDS = 2;

/**
 * Words a finished sentence almost never ends on: articles, possessives,
 * conjunctions, a few prepositions and fillers. Moonshine may end a line at
 * a pause with a period anyway ("Let me look at the."), so a period after
 * one of these still waits for more. Words that often end a sentence ("I
 * think so.", "Turn it on.") are left out, so those turns aren't held up.
 */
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

/** Seconds of quiet after `line`, the turn's last line, that end the turn. */
export function turnGapSeconds(line: string): number {
  const text = line.trim().replace(/["'”’)\]]+$/u, '');
  if (/(\.\.\.|…|[,;:\-–—])$/u.test(text)) return UNFINISHED_GAP_SECONDS;
  // A question or an exclamation is finished whatever its last word.
  if (/[?!]$/u.test(text)) return COMPLETE_GAP_SECONDS;
  const lastWord = /([\p{L}'’]+)\.?$/u.exec(text)?.[1]?.toLowerCase();
  if (lastWord !== undefined && LEADING_WORDS.has(lastWord))
    return UNFINISHED_GAP_SECONDS;
  return text.endsWith('.') ? COMPLETE_GAP_SECONDS : FALLBACK_GAP_SECONDS;
}

export interface TurnEvents {
  /** The turn so far, as the person speaks. */
  partial(text: string): void;
  /** The finished turn. */
  final(text: string): void;
}

/**
 * Joins recognized lines into turns, in audio time: a turn ends once
 * `gapSamples(lastLine)` of audio pass after a completed line with no new
 * line open.
 */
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

  /** `samples` more audio arrived. */
  advance(samples: number): void {
    if (this.open || this.done.length === 0) return;
    this.quiet += samples;
    if (this.quiet < this.gap) return;
    const turn = this.join(this.done);
    this.reset();
    this.events.final(turn);
  }

  /** Every line heard so far, the open one included. */
  text(): string {
    return this.join([...this.done, this.current].filter(Boolean));
  }

  /** Drops the turn in progress (mute, or the worker stops listening). */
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
  /** One frame of 16 kHz mono audio; may run a recognition pass. */
  accept(samples: Float32Array): void;
  /** Forgets what was heard so far (the call stopped listening). */
  reset(): void;
  close(): void;
}

const MODEL_ARCH = {
  tiny: 'TinyStreaming',
  small: 'SmallStreaming',
  medium: 'MediumStreaming',
} as const;

async function loadTranscriber(
  files: AsrModelFiles,
): Promise<MoonshineTranscriber> {
  const { loadMoonshineModule, Transcriber, ModelArch } = loadMoonshine();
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
  // The engine holds its own copy; drop ours (hundreds of megabytes).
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
    close() {
      stream.close();
      transcriber.close();
    },
  };
}

export interface DictationRecognizer {
  /** Starts a take; anything left of the previous one is dropped. */
  begin(): void;
  /** One frame of the take's 16 kHz mono audio; may run a recognition pass. */
  accept(samples: Float32Array): void;
  /** Ends the take: recognizes what is left and returns all of its words. */
  finish(): string;
  /** Ends the take with no transcript. */
  discard(): void;
  close(): void;
}

/**
 * Dictation, one take at a time, with the model loaded once for every take.
 * A take never ends at a pause: its words are every line from `begin` to
 * `finish`, joined as a call's turn joins them. `interim` hears the take's
 * words so far as they change.
 */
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
      // Stopping runs a last pass, so the line still open completes.
      take.stream.stop();
      const text = take.lines.text();
      end();
      return text;
    },
    discard: end,
    close() {
      end();
      transcriber.close();
    },
  };
}
