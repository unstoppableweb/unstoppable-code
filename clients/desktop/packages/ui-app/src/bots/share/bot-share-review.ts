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

export const SHARE_EVERYTHING = { plugins: true, routines: true } as const;

export interface BotShareProblem {
  readonly key: string;
  readonly finding: BotContentFinding;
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

export function botShareCanShare(
  problems: readonly BotShareProblem[],
): boolean {
  return problems.length === 0;
}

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

export function botShareCarriesWorkflowText(
  document: Pick<SharedBotDocument, 'routines'>,
): boolean {
  return document.routines.some(isSharedWorkflowRoutine);
}
