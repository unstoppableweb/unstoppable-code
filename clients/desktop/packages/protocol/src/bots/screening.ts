/**
 * Content screening for a shared Bot (CAN-9524). The server runs it before
 * it stores or publishes a Bot, and the desktop share dialog runs the same
 * function to preview the result, so both sides agree on what is blocked.
 *
 * A secret blocks the share. An absolute path that only exists on one
 * machine, or an email address, is a warning only. Findings name the part,
 * the line and the kind (and, for a secret, the rule), never the matched
 * text. Pure: no I/O, network or logging.
 */
import {
  findSharedTextCredentialRule,
  sharedContainerDefinitionTextContainsMachinePath,
  type SharedTextCredentialRule,
} from '../shared-containers/capability-definitions';
import { sharedSkillSecretRuleLabel } from '../skills/secret-scan';
import type { SharedBotDocument } from './share';

/** The error code a host returns when a shared Bot holds a secret. */
export const SHARED_BOT_SECRET_DETECTED_CODE = 'bot_secret_detected';

/** Most findings of each list a screening returns. */
export const SHARED_BOT_SCREENING_MAX_FINDINGS = 100;

/** The text of a routine a finding points to. */
export type SharedBotRoutineField =
  | 'id'
  | 'name'
  | 'prompt'
  | 'references'
  | 'model'
  | 'plugins'
  | 'workflow'
  | 'inputs';

/**
 * Where in the Bot a finding is. A routine is named by its 1-based position,
 * never by its id: the id is screened too, so a finding must not echo it.
 */
export type SharedBotScreenedPart =
  | 'name'
  | 'description'
  | 'instructions'
  | 'glyph'
  | 'plugins'
  | { routine: number; field: SharedBotRoutineField };

export type BotContentFindingKind = 'secret' | 'local-path' | 'email';

export interface BotContentFinding {
  part: SharedBotScreenedPart;
  /** 1-based line within the part's text. */
  line: number;
  kind: BotContentFindingKind;
  /** For a secret, which check it tripped. */
  rule?: SharedTextCredentialRule;
}

export interface SharedBotScreeningResult {
  /** Secrets: the share is refused while any remain. */
  blocked: BotContentFinding[];
  /**
   * Local paths and email addresses. Main still shares them; the Share
   * dialog lists them with the secrets as problems and offers Share only once
   * none remain (CAN-10029).
   */
  warnings: BotContentFinding[];
}

// Starts only at the beginning of a run of address characters, so a long
// run is not rescanned from every position; dots delimit the domain labels.
const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

interface ScreenedText {
  part: SharedBotScreenedPart;
  text: string;
}

/** Every string a value holds, depth first, one per line of the result. */
function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).flatMap(stringLeaves);
  }
  return [];
}

function glyphText(glyph: SharedBotDocument['glyph']): string {
  if (glyph.kind === 'icon') return glyph.name;
  if (glyph.kind === 'emoji') return glyph.emoji;
  return '';
}

/**
 * Every free text a validated Bot keeps. The fields left out are fixed by
 * the validator to a Bot id (`bot_` plus a ULID), enum, color, cron
 * expression or a slice of the prompt (a reference's `displayText`); the
 * CAN-9524 screening golden lists them and fails on any other string. A
 * routine id only has a loose id pattern, which an access key also fits, so
 * it is screened. A workflow routine's text is screened whole, and its
 * input names one per line; its source and hash are fixed in shape.
 */
function screenedTexts(doc: SharedBotDocument): ScreenedText[] {
  const texts: ScreenedText[] = [
    { part: 'name', text: doc.name },
    { part: 'description', text: doc.description ?? '' },
    { part: 'instructions', text: doc.instructions },
    { part: 'glyph', text: glyphText(doc.glyph) },
    { part: 'plugins', text: stringLeaves(doc.plugins).join('\n') },
  ];
  for (const [index, { id, name, action }] of doc.routines.entries()) {
    const routine = (field: SharedBotRoutineField, text: string): void => {
      texts.push({ part: { routine: index + 1, field }, text });
    };
    routine('id', id);
    routine('name', name);
    if (action.kind === 'workflow') {
      routine('workflow', action.pipeline.rawPipeline);
      routine('inputs', action.inputNames.join('\n'));
      continue;
    }
    routine('prompt', action.prompt);
    routine(
      'references',
      (action.promptReferences ?? [])
        .flatMap((ref) =>
          ref.kind === 'file' ? [ref.relativePath] : stringLeaves(ref.plugin),
        )
        .join('\n'),
    );
    const model = action.modelConfig;
    routine(
      'model',
      [model?.model, model?.agent?.remoteId]
        .filter((text) => text !== undefined)
        .join('\n'),
    );
    routine('plugins', stringLeaves(action.plugins).join('\n'));
  }
  return texts;
}

/** Findings collected up to {@link SHARED_BOT_SCREENING_MAX_FINDINGS}. */
class FindingList {
  readonly items: BotContentFinding[] = [];
  get full(): boolean {
    return this.items.length >= SHARED_BOT_SCREENING_MAX_FINDINGS;
  }
  add(finding: BotContentFinding): void {
    if (!this.full) this.items.push(finding);
  }
}

/**
 * The secret findings of one text, one per line that trips a check. A
 * secret only the whole text trips (one spread over lines) is reported on
 * the first line where the text up to it trips the check.
 */
function addSecretFindings(
  into: FindingList,
  part: SharedBotScreenedPart,
  lines: readonly string[],
  text: string,
): void {
  const check = findSharedTextCredentialRule;
  const whole = check(text);
  if (whole === null) return;
  let found = false;
  for (const [index, line] of lines.entries()) {
    if (into.full) return;
    const rule = check(line);
    if (rule === null) continue;
    into.add({ part, line: index + 1, kind: 'secret', rule });
    found = true;
  }
  if (found) return;
  let low = 1;
  let high = lines.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (check(lines.slice(0, middle).join('\n')) === null) low = middle + 1;
    else high = middle;
  }
  into.add({ part, line: low, kind: 'secret', rule: whole });
}

/** The warning kinds one line trips: a local path, an email address. */
function lineWarningKinds(line: string): BotContentFindingKind[] {
  return [
    ...(sharedContainerDefinitionTextContainsMachinePath(line)
      ? (['local-path'] as const)
      : []),
    ...(EMAIL_PATTERN.test(line) ? (['email'] as const) : []),
  ];
}

/**
 * Every kind one line trips on its own, uncapped: the screener's per-line
 * checks. A secret only a run of lines trips is not seen here; callers check
 * the whole text with `findSharedTextCredentialRule` too (CAN-10030).
 */
export function screenSharedBotLine(
  line: string,
): readonly BotContentFindingKind[] {
  return [
    ...(findSharedTextCredentialRule(line) === null
      ? []
      : (['secret'] as const)),
    ...lineWarningKinds(line),
  ];
}

function addWarningFindings(
  into: FindingList,
  part: SharedBotScreenedPart,
  lines: readonly string[],
): void {
  for (const [index, line] of lines.entries()) {
    for (const kind of lineWarningKinds(line)) {
      if (into.full) return;
      into.add({ part, line: index + 1, kind });
    }
  }
}

/**
 * Screens every free text a Bot keeps (see `screenedTexts`). Pass a
 * validated document. Each list holds at most
 * {@link SHARED_BOT_SCREENING_MAX_FINDINGS} findings, capped while they are
 * collected.
 */
export function screenSharedBotContent(
  doc: SharedBotDocument,
): SharedBotScreeningResult {
  const blocked = new FindingList();
  const warnings = new FindingList();
  for (const { part, text } of screenedTexts(doc)) {
    if (text.length === 0) continue;
    if (blocked.full && warnings.full) break;
    const lines = text.split(/\r\n|\r|\n/);
    if (!blocked.full) addSecretFindings(blocked, part, lines, text);
    if (!warnings.full) addWarningFindings(warnings, part, lines);
  }
  return { blocked: blocked.items, warnings: warnings.items };
}

function partPhrase(part: SharedBotScreenedPart): string {
  if (part === 'name') return 'its name';
  if (part === 'description') return 'its description';
  if (part === 'instructions') return 'its instructions';
  if (part === 'glyph') return 'its icon';
  if (part === 'plugins') return 'its plugins';
  const routine = `routine ${part.routine}`;
  switch (part.field) {
    case 'id':
      return `the id of ${routine}`;
    case 'name':
      return `the name of ${routine}`;
    case 'prompt':
      return `the prompt of ${routine}`;
    case 'references':
      return `a prompt reference of ${routine}`;
    case 'model':
      return `the model of ${routine}`;
    case 'plugins':
      return `a plugin of ${routine}`;
    case 'workflow':
      return `the workflow of ${routine}`;
    case 'inputs':
      return `an input name of ${routine}`;
  }
}

/**
 * Why sharing a Bot stopped. It names where and which kind of secret, never
 * the value, and never claims the Bot is otherwise free of secrets.
 */
export function sharedBotSecretMessage(finding: BotContentFinding): string {
  const what =
    finding.rule === undefined
      ? ''
      : `${sharedSkillSecretRuleLabel(finding.rule)} in `;
  return `This Bot looks like it contains a secret (${what}${partPhrase(finding.part)}, line ${finding.line}). Remove it, or replace it with a placeholder, then share again.`;
}
