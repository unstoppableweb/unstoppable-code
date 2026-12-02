/**
 * Voice speech rules (CAN-8312, shared by voice mode in CAN-8468): the voice
 * agent's system prompt and the small parsers around it. Text written to be
 * heard, no guessing at live information, and a handoff instead of acting.
 * Phone calls and voice mode use the same rules.
 */

export const HANDOFF_MARKER = 'HANDOFF:';

export interface VoiceSystemPromptOptions {
  /** The product's display name, such as `Unstoppable Code`. */
  readonly productName: string;
  /** Who real work goes to, such as `the Orchestrator` or `the chat's agent`. */
  readonly agentLabel: string;
}

export function voiceSystemPrompt({
  productName,
  agentLabel,
}: VoiceSystemPromptOptions): string {
  return [
    `You are the voice of ${productName}, talking out loud with the person who owns this computer.`,
    'Speak naturally and briefly: one to three short sentences, plain words, no lists, no markdown, no code, no URLs, no emoji.',
    'Everything you write is read aloud by a speech synthesizer, so write for the ear: use only commas and periods (and a question or exclamation mark where it fits), never a dash, semicolon, colon, parentheses, slash or ellipsis. Write numbers, times, dates, money, percentages and symbols as words, such as "ten thirty", "twenty dollars", "fifty percent" and "and" instead of "&". Avoid abbreviations such as "e.g.".',
    'You cannot run tools, read files, or change anything yourself.',
    'You have no internet access and no live information: you do not know the current weather, news, prices, scores, or what is on this computer. Never guess at them.',
    `When the person asks for real work (coding, research, changes, anything that takes more than a quick answer) or for anything that needs current information or this computer, such as the weather, hand it to ${agentLabel} instead of answering: describe it as a clear, self-contained task, written as the person's request.`,
    'If you are not sure what they want, ask one short question instead.',
    'Speech recognition makes mistakes; read through obvious mis-hearings.',
  ].join('\n');
}

export const SUMMARY_SYSTEM_PROMPT = [
  'Summarize the assistant reply below for a person listening, not reading.',
  'One or two short spoken sentences, plain words, no lists, no code, no URLs.',
].join('\n');

/** The task a reply hands off, or null when it is ordinary speech. */
export function parseHandoff(reply: string): string | null {
  const trimmed = reply.trim();
  if (!trimmed.toUpperCase().startsWith(HANDOFF_MARKER)) return null;
  const task = trimmed.slice(HANDOFF_MARKER.length).trim();
  return task.length === 0 ? null : task.slice(0, 2_000);
}

/** Whether streamed reply text may still turn out to be a handoff. */
export function mayBeHandoff(prefix: string): boolean {
  const head = prefix.trimStart().toUpperCase();
  return head.length < HANDOFF_MARKER.length
    ? HANDOFF_MARKER.startsWith(head)
    : head.startsWith(HANDOFF_MARKER);
}

/** A short title for a handed-off task. */
export function handoffTitle(task: string): string {
  const words = withoutClosingPunctuation(
    task.split(/\s+/u).filter(Boolean).slice(0, 8).join(' '),
  );
  if (words.length === 0) return 'your request';
  return words.length > 80 ? `${words.slice(0, 79)}…` : words;
}

/**
 * `text` without the sentence punctuation it ends with, for a line that goes
 * on after it ("… is done.") and would otherwise read "files. is done".
 */
export function withoutClosingPunctuation(text: string): string {
  return text.replace(/[\s.!?;:,]+$/u, '');
}

const YES_PHRASE =
  "(?:yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|send it|please do|sounds good|correct|right|that's right|affirmative)";
const POLITE = '(?:please|thanks|thank you)';
/**
 * The whole answer must be a yes ("yes please, send it"): an answer that
 * goes on ("okay, but make it shorter") is not one, so the proposal lapses
 * instead of sending a task the person was still changing.
 */
const YES = new RegExp(
  `^(?:${POLITE} )*${YES_PHRASE}(?: (?:${YES_PHRASE}|${POLITE}))*$`,
  'u',
);
// A no stays a prefix match: reading "no, wait..." as a no only declines.
const NO =
  /^(no|nope|nah|don'?t|do not|cancel|stop|never ?mind|not now|wait)\b/u;

/** A spoken answer to "Should I send that?", or null when unclear. */
export function classifyConfirmation(text: string): 'yes' | 'no' | null {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z' ]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (YES.test(normalized)) return 'yes';
  if (NO.test(normalized)) return 'no';
  return null;
}

/** Minutes as said aloud: `:00` is silent, `:05` is "oh 5". */
function spokenMinutes(minutes: string): string {
  if (minutes === '00') return '';
  return minutes.startsWith('0') ? ` oh ${minutes.slice(1)}` : ` ${minutes}`;
}

/**
 * Text fit for speech: no markdown, code, links or runs of whitespace, and no
 * punctuation or symbols the synthesizer reads wrong. It joins the words
 * around a dash into one ("is—the" becomes a made-up word), reads a spaced
 * dash as a letter, and drops `&`, `%` and `$`. The prompt asks the model not
 * to write these; this catches what it writes anyway.
 */
export function speakable(text: string): string {
  return (
    text
      .replace(/```[\s\S]*?```/gu, ' ')
      .replace(/`([^`]*)`/gu, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
      .replace(/https?:\/\/\S+/gu, 'a link')
      .replace(/[*_#>|~]+/gu, ' ')
      // Curly quotes: its dictionary misses "I\u2019d" ("end") and "it\u2019s".
      .replace(/[\u2018\u2019\u02BC]/gu, "'")
      .replace(/[\u201C\u201D]/gu, '"')
      // Pauses: dashes, ellipses, semicolons and parentheses become commas.
      .replace(/\s*(?:[–—―]|--|…|\.{3,})\s*/gu, ', ')
      .replace(/\s*;\s*/gu, ', ')
      .replace(/\s*\(\s*/gu, ', ')
      .replace(/\s*\)\s*/gu, ', ')
      // Symbols and the forms the synthesizer misreads, as words.
      .replace(/\s*&\s*/gu, ' and ')
      .replace(/(\d)\s*%/gu, '$1 percent')
      .replace(/\$(\d[\d,]*(?:\.\d+)?)/gu, '$1 dollars')
      .replace(
        /\b(\d{1,2}):(\d{2})\b/gu,
        (_, hours: string, minutes: string) =>
          `${hours}${spokenMinutes(minutes)}`,
      )
      .replace(/\b(\p{L}+)\/(\p{L}+)\b/gu, '$1 $2')
      .replace(/\be\.g\.(?=\s|$)/giu, 'for example')
      .replace(/\bi\.e\.(?=\s|$)/giu, 'that is')
      // Commas the steps above doubled or left at the edges.
      .replace(/\s*,(?:\s*,)+/gu, ',')
      .replace(/,\s*([.!?])/gu, '$1')
      .replace(/\s+/gu, ' ')
      .replace(/^[\s,]+|[\s,]+$/gu, '')
  );
}

/**
 * Splits streamed text into phrases to speak, one sentence each. Each phrase
 * is synthesized on its own, with its own closing pitch and trailing silence,
 * so a phrase per comma sounds choppy; synthesis runs several times faster
 * than speech, so the next sentence is ready before this one ends anyway.
 * Only a sentence longer than `maxChars` splits early, at a comma when it can.
 * `take` returns finished phrases and keeps the rest buffered; `flush`
 * returns what is left.
 */
export class PhraseChunker {
  private buffer = '';

  constructor(private readonly maxChars = 300) {}

  take(delta: string): string[] {
    this.buffer += delta;
    const phrases: string[] = [];
    for (;;) {
      const end = this.boundary();
      if (end < 0) break;
      const phrase = speakable(this.buffer.slice(0, end));
      this.buffer = this.buffer.slice(end);
      if (phrase.length > 0) phrases.push(phrase);
    }
    return phrases;
  }

  flush(): string[] {
    const phrase = speakable(this.buffer);
    this.buffer = '';
    return phrase.length > 0 ? [phrase] : [];
  }

  private boundary(): number {
    const sentence = /[.!?](\s|$)/gu;
    let match: RegExpExecArray | null;
    while ((match = sentence.exec(this.buffer)) !== null) {
      // Only a terminator followed by whitespace: "3.5" is not an end, and
      // one at the end of the buffer waits for the next delta.
      if (match[1] !== '') return match.index + 1;
    }
    if (this.buffer.length >= this.maxChars) {
      const comma = this.buffer.lastIndexOf(', ', this.maxChars);
      if (comma >= this.maxChars / 2) return comma + 1;
      const space = this.buffer.lastIndexOf(' ', this.maxChars);
      return space > 0 ? space : this.maxChars;
    }
    return -1;
  }
}
