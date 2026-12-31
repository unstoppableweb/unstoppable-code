import {
  isSharedWorkflowRoutine,
  sharedBotSecretMessage,
  type BotContentFinding,
  type SharedBotDocument,
  type SharedBotScreenedPart,
  type SharedBotScreeningResult,
} from '@canopy/protocol/bots';
import { BOT_SHARE_COPY } from '../bots-copy';
import { sharedBotNeededPlugins } from './SharedBotPreview';

/**
 * CAN-10029 rule R4: a share carries everything that can be shared. The
 * Share dialog reads and publishes with this, so the preview's content hash
 * is the hash of what is sent.
 */
export const SHARE_EVERYTHING = { plugins: true, routines: true } as const;

/** One row of the Share dialog's problems table. */
export interface BotShareProblem {
  readonly key: string;
  /** The finding itself, so a later Fix (CAN-10030) can act on its row. */
  readonly finding: BotContentFinding;
  /** Where it is, as the person reads it: "Line 4", "Description". */
  readonly where: string;
  readonly problem: string;
}

function partOrder(part: SharedBotScreenedPart): number {
  if (part === 'instructions') return 0;
  if (typeof part === 'string')
    return ['name', 'description', 'glyph', 'plugins'].indexOf(part) + 1;
  return 10 + part.routine;
}

function partKey(part: SharedBotScreenedPart): string {
  return typeof part === 'string'
    ? part
    : `routine-${String(part.routine)}-${part.field}`;
}

function whereOf(finding: BotContentFinding): string {
  const { part } = finding;
  if (part === 'instructions') return BOT_SHARE_COPY.problemLine(finding.line);
  return typeof part === 'string'
    ? BOT_SHARE_COPY.field[part]
    : BOT_SHARE_COPY.field.routine(part.routine);
}

function problemOf(finding: BotContentFinding): string {
  return finding.kind === 'secret'
    ? sharedBotSecretMessage(finding)
    : BOT_SHARE_COPY.problem[finding.kind];
}

/**
 * CAN-10029 rule R1: the one list of what stops a share, from main's one
 * screen of the copy it would send: its secrets and its warnings (local
 * paths, email addresses). The callout's count and the preview's table both
 * read this list; one finding per place and kind, ordered as the Bot reads.
 */
export function botShareProblems(
  screening: SharedBotScreeningResult,
): readonly BotShareProblem[] {
  const seen = new Set<string>();
  const problems: BotShareProblem[] = [];
  for (const finding of [...screening.blocked, ...screening.warnings]) {
    const key = `${partKey(finding.part)}-${String(finding.line)}-${finding.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push({
      key,
      finding,
      where: whereOf(finding),
      problem: problemOf(finding),
    });
  }
  return problems.sort(
    (a, b) =>
      partOrder(a.finding.part) - partOrder(b.finding.part) ||
      partKey(a.finding.part).localeCompare(partKey(b.finding.part)) ||
      a.finding.line - b.finding.line,
  );
}

/** CAN-10029 rule R2: a Bot is shared only once no problem remains. */
export function botShareCanShare(
  problems: readonly BotShareProblem[],
): boolean {
  return problems.length === 0;
}

/**
 * CAN-10029 rule R3: the counts line, from the same document main hashed and
 * would send: "2 plugins, 1 routine", or none when it carries neither.
 */
export function botShareIncludedSummary(
  document: Pick<SharedBotDocument, 'plugins' | 'routines'>,
): string {
  const plugins = sharedBotNeededPlugins(document).length;
  const routines = document.routines.length;
  const parts = [
    ...(plugins > 0 ? [BOT_SHARE_COPY.pluginCount(plugins)] : []),
    ...(routines > 0 ? [BOT_SHARE_COPY.routineCount(routines)] : []),
  ];
  return parts.length === 0
    ? BOT_SHARE_COPY.instructionsOnly
    : parts.join(', ');
}

/**
 * CAN-9924 rule O: the GitHub repositories a share names, which may be
 * private. The dialog lists them by name before anything is shared.
 */
export function botShareGitHubSources(
  document: Pick<SharedBotDocument, 'plugins' | 'routines'>,
): readonly string[] {
  const repos = new Set<string>();
  for (const ref of sharedBotNeededPlugins(document)) {
    const source = ref.type === 'skill' ? ref.source : ref.marketplace;
    if (source.type === 'github') repos.add(`github.com/${source.repo}`);
  }
  return [...repos];
}

/** Whether the share carries any workflow's whole text (CAN-9550). */
export function botShareCarriesWorkflowText(
  document: Pick<SharedBotDocument, 'routines'>,
): boolean {
  return document.routines.some(isSharedWorkflowRoutine);
}
