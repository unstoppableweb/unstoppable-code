/**
 * What the voice says the moment it takes a request, before any work is
 * done. A fixed line plays at once (the voice agent's own line would cost a
 * longer model run), so each kind keeps a large pool and a session never
 * repeats one of its recent lines: the same "Let me check." every time
 * sounds canned. None names an agent or talks about handing work off.
 *
 * A few lines carry a delivery cue for the cloud voice (a thoughtful "Hmm",
 * a warm "You got it"); most are plain, none laughs, and a cued line is
 * never followed by another of its kind.
 */
import type { VoiceDeliveryCue } from '@canopy/protocol/canopy-core';

/** What the person asked for, as its acknowledgement speaks it. */
export type AcknowledgementKind = 'lookup' | 'think' | 'task';

/** One authored acknowledgement: its words and, rarely, how it is said. */
export interface AcknowledgementLine {
  readonly text: string;
  readonly cue?: VoiceDeliveryCue;
}

const LOOKUP: readonly AcknowledgementLine[] = [
  { text: 'Let me check.' },
  { text: 'Hmm, let me check.', cue: 'thoughtful' },
  { text: "One sec, I'll look." },
  { text: 'Let me look that up.' },
  { text: 'Checking now.' },
  { text: 'Give me a second.' },
  { text: 'On it, one moment.' },
  { text: 'Oh, let me find out.', cue: 'curious' },
  { text: 'Looking into it.' },
  { text: 'Good question, let me see.', cue: 'curious' },
  { text: "Hang on, I'll check." },
  { text: 'Let me pull that up.' },
  { text: 'Sure, one moment.' },
  { text: "I'll find that for you." },
  { text: 'Let me take a look.' },
  { text: 'Just a moment.' },
  { text: 'Okay, looking now.' },
  { text: 'Let me see what I can find.' },
  { text: 'Sure, checking.' },
  { text: 'Give me a moment to look.' },
  { text: "I'll check on that." },
  { text: 'One moment while I look.' },
  { text: 'Let me dig that up.' },
  { text: 'Okay, let me see.' },
  { text: 'Searching now.' },
];

const THINK: readonly AcknowledgementLine[] = [
  { text: 'Hmm, let me think about that.', cue: 'thoughtful' },
  { text: 'Good question. Give me a minute.' },
  { text: 'Let me mull that over.' },
  { text: 'Hmm, let me think it through.', cue: 'thoughtful' },
  { text: 'Let me work through that.' },
  { text: 'Give me a moment to think.' },
  { text: "That's worth a careful look. One moment." },
  { text: 'Let me weigh that up.' },
  { text: 'Interesting. Let me think.', cue: 'thoughtful' },
  { text: 'Let me give that some thought.' },
  { text: 'Okay, thinking it over.' },
  { text: 'Let me sort through that.' },
  { text: 'Good one. Let me think on it.' },
  { text: 'Let me consider the options.' },
];

const TASK: readonly AcknowledgementLine[] = [
  { text: 'On it.' },
  { text: "I'll get started on that." },
  { text: 'Okay, starting now.' },
  { text: "Sure, I'm on it." },
  { text: 'Got it. Starting now.' },
  { text: 'Will do.' },
  { text: "Okay, I'll take care of it." },
  { text: 'Consider it started.' },
  { text: 'On it now.' },
  { text: 'Sure thing, getting started.' },
  { text: "Okay, I'll get on it." },
  { text: "Got it, I'll get going." },
  { text: 'Starting on that now.' },
  { text: "I'll get that going." },
  { text: 'Okay, leave it with me.', cue: 'warm' },
  { text: 'You got it.', cue: 'warm' },
  { text: "Alright, I'm on it." },
  { text: "Sure, I'll handle it." },
];

export const ACKNOWLEDGEMENTS: Readonly<
  Record<AcknowledgementKind, readonly AcknowledgementLine[]>
> = { lookup: LOOKUP, think: THINK, task: TASK };

/**
 * A line from `kind`'s pool that is not among `recent` (its texts, newest
 * last), chosen with `random` (from zero up to one). Right after a cued line
 * only plain ones are offered, so a cue stays rare even when chance favors
 * it. `recent` is updated, keeping about half a pool, so a session goes
 * through many lines before any comes back.
 */
export function pickAcknowledgement(
  kind: AcknowledgementKind,
  recent: string[],
  random: () => number,
): AcknowledgementLine {
  const pool = ACKNOWLEDGEMENTS[kind];
  const fallback: AcknowledgementLine = pool[0] ?? { text: '' };
  const last = pool.find((line) => line.text === recent[recent.length - 1]);
  const fresh = pool.filter(
    (line) =>
      !recent.includes(line.text) &&
      (last?.cue === undefined || line.cue === undefined),
  );
  const choices = fresh.length > 0 ? fresh : pool;
  const index = Math.min(
    choices.length - 1,
    Math.max(0, Math.floor(random() * choices.length)),
  );
  const line = choices[index] ?? fallback;
  recent.push(line.text);
  const keep = Math.floor(pool.length / 2);
  if (recent.length > keep) recent.splice(0, recent.length - keep);
  return line;
}
