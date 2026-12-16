/**
 * What the voice says the moment it takes a request, before any work is
 * done. A fixed line plays at once (the voice agent's own line would cost a
 * longer model run), so each kind keeps a large pool and a session never
 * repeats one of its recent lines: the same "Let me check." every time
 * sounds canned. None names an agent or talks about handing work off.
 */

/** What the person asked for, as its acknowledgement speaks it. */
export type AcknowledgementKind = 'lookup' | 'think' | 'task';

const LOOKUP: readonly string[] = [
  'Let me check.',
  "One sec, I'll look.",
  'Let me look that up.',
  'Checking now.',
  'Give me a second.',
  'On it, one moment.',
  'Let me find out.',
  'Looking into it.',
  'Good question, let me see.',
  "Hang on, I'll check.",
  'Let me pull that up.',
  'Sure, one moment.',
  "I'll find that for you.",
  'Let me take a look.',
  'Just a moment.',
  'Okay, looking now.',
  'Let me see what I can find.',
  'Sure, checking.',
  'Give me a moment to look.',
  "I'll check on that.",
  'One moment while I look.',
  'Let me dig that up.',
  'Okay, let me see.',
  'Searching now.',
];

const THINK: readonly string[] = [
  'Let me think about that.',
  'Good question. Give me a minute.',
  'Let me mull that over.',
  'Hmm, let me think it through.',
  'Let me work through that.',
  'Give me a moment to think.',
  "That's worth a careful look. One moment.",
  'Let me weigh that up.',
  'Interesting. Let me think.',
  'Let me give that some thought.',
  'Okay, thinking it over.',
  'Let me sort through that.',
  'Good one. Let me think on it.',
  'Let me consider the options.',
];

const TASK: readonly string[] = [
  'On it.',
  "I'll get started on that.",
  'Okay, starting now.',
  "Sure, I'm on it.",
  'Got it. Starting now.',
  'Will do.',
  "Okay, I'll take care of it.",
  'Consider it started.',
  'On it now.',
  'Sure thing, getting started.',
  "Okay, I'll get on it.",
  "Got it, I'll get going.",
  'Starting on that now.',
  "I'll get that going.",
  'Okay, leave it with me.',
  'You got it.',
  "Alright, I'm on it.",
  "Sure, I'll handle it.",
];

export const ACKNOWLEDGEMENTS: Readonly<
  Record<AcknowledgementKind, readonly string[]>
> = { lookup: LOOKUP, think: THINK, task: TASK };

/**
 * A line from `kind`'s pool that is not among `recent` (newest last), chosen
 * with `random` (from zero up to one). `recent` is updated, keeping about
 * half a pool, so a session goes through many lines before any comes back.
 */
export function pickAcknowledgement(
  kind: AcknowledgementKind,
  recent: string[],
  random: () => number,
): string {
  const pool = ACKNOWLEDGEMENTS[kind];
  const fresh = pool.filter((line) => !recent.includes(line));
  const choices = fresh.length > 0 ? fresh : pool;
  const index = Math.min(
    choices.length - 1,
    Math.max(0, Math.floor(random() * choices.length)),
  );
  const line = choices[index] ?? pool[0] ?? '';
  recent.push(line);
  const keep = Math.floor(pool.length / 2);
  if (recent.length > keep) recent.splice(0, recent.length - keep);
  return line;
}
