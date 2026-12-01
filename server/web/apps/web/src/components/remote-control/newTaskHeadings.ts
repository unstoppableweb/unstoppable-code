/**
 * Rotating headings for the New Task composer on the web portal.
 *
 * Desktop Home no longer shows a rotating headline above the composer; this
 * pool stays web-only. Phrases are written for someone who arrived in a
 * browser to ask a question rather than to work on a project, so they avoid
 * the build/ship/debug vocabulary and "today" daily-ritual framing.
 *
 * Index 0 is the default the component falls back to when no heading is
 * supplied, so it is the most neutral of the set rather than the most
 * characterful.
 *
 * Three further rules, each learned from a phrase that was cut:
 *
 * - No phrase may presume the visitor has been here before. "Where to next?"
 *   asks someone who has not been anywhere yet where to go next.
 * - Every phrase must be an OPEN question. "Got something in mind?" can be
 *   answered "yes", which invites nothing into the composer underneath it.
 * - Nothing may narrow the surface to work. "What's the task?" turns an open
 *   assistant into a ticket queue, which is the same mistake, in one word,
 *   that "What are we improving today?" made in five.
 */
export const NEW_TASK_HEADINGS: readonly string[] = [
  'What can I help with?',
  "What's on your mind?",
  'What are you working on?',
  'Where should we start?',
  'What do you want to get done?',
  'What can we figure out?',
  'What should we look at first?',
  'What would you like to do?',
  'What are you curious about?',
  "What's the goal?",
];

/** The fallback for any host that does not supply one. */
export const DEFAULT_NEW_TASK_HEADING = NEW_TASK_HEADINGS[0];

/**
 * Picks one heading at random.
 *
 * MUST be called on the server (a server component that then passes the result
 * down as a prop), never during a client render. `RemoteControlShell` is a statically
 * imported client component, so Next server-renders it: picking during render
 * would give the server and the browser different text and React would report
 * a hydration mismatch. Picking in a mount effect instead would avoid the
 * mismatch but visibly swap the heading after first paint. Choosing once on
 * the server and threading the value down has neither problem, re-rolls on
 * every full page load, and matches how this page already hands flags to the
 * client.
 */
export function pickNewTaskHeading(): string {
  const index = Math.floor(Math.random() * NEW_TASK_HEADINGS.length);
  return NEW_TASK_HEADINGS[index] ?? DEFAULT_NEW_TASK_HEADING;
}
