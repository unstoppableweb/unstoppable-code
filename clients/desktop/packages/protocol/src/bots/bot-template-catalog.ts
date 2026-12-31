/**
 * CAN-10551: curated Bot templates served by the catalog instead of the
 * build. One content shape and one validator, run by the web on every write
 * and again by a desktop on every read. Pure: no I/O, no hashing (hosts hash
 * `canonicalBotTemplateContentJson` with their own SHA-256).
 *
 * The text checks are a screen, not a guarantee: they keep addresses, links,
 * paths, markup and token-like runs out of plain prose, and refuse known
 * secret signatures. The ground rules are never catalog content; the app
 * appends its own (`BOT_TEMPLATE_GROUND_RULES`).
 */
import { z } from 'zod';
import { BOT_ICON_NAMES } from '../bot-glyph';
import { SIDEBAR_ITEM_GROUP_COLORS } from '../sidebar/sidebar-item-groups';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
} from '../canopy-core/core/bots/record';
import { containsSecretMaterial } from '../capability-files';
import {
  MAX_SHARED_AUTOMATION_NAME_LENGTH,
  validateEmbeddedSharedAutomationCronTrigger,
  validateEmbeddedSharedAutomationPromptFields,
} from '../automations';
import { BOT_TRIGGER_EVENT_KINDS } from './bot-triggers';

export const BOT_TEMPLATE_CATALOG_API_VERSION = 1;
/** Canonical UTF-8 bytes of one template's content. */
export const BOT_TEMPLATE_CONTENT_MAX_BYTES = 8 * 1024;

const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const NAME_TEXT = /^[A-Za-z0-9 ]+$/;
// Plain ASCII prose only: no `@`, `/`, `#`, `<`, `[`, backticks or `$`.
const PROSE_TEXT = /^[A-Za-z0-9 .,:;'"()?!-]+$/;
const TOKEN_RUN = /[A-Za-z0-9_+/=-]{20,}/g;

/** The sources a template may suggest: the ones Bot provenance records. */
const SUGGESTED_SOURCES = ['linear', 'github', 'webhook'] as const;

const prose = (max: number): z.ZodString => z.string().min(1).max(max);

export const BotTemplateContentSchema = z.strictObject({
  name: z.string().min(1).max(BOT_NAME_MAX_LENGTH),
  description: prose(BOT_DESCRIPTION_MAX_LENGTH),
  glyph: z.strictObject({
    kind: z.literal('icon'),
    name: z.enum(BOT_ICON_NAMES),
    color: z.strictObject({
      kind: z.literal('theme'),
      key: z.enum(SIDEBAR_ITEM_GROUP_COLORS),
    }),
  }),
  job: z.array(prose(1000)).min(1).max(10),
  suggestedTriggers: z.strictObject({
    linear: z.array(z.enum(BOT_TRIGGER_EVENT_KINDS.linear)).min(1).optional(),
    github: z.array(z.enum(BOT_TRIGGER_EVENT_KINDS.github)).min(1).optional(),
    webhook: z.array(z.enum(BOT_TRIGGER_EVENT_KINDS.webhook)).min(1).optional(),
  }),
  routines: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(64),
        name: prose(MAX_SHARED_AUTOMATION_NAME_LENGTH),
        schedule: z.strictObject({
          kind: z.literal('cron'),
          expression: z.string().min(1).max(128),
          timezone: z.literal('local'),
        }),
        prompt: prose(1000),
      }),
    )
    .max(3),
});

export type CuratedBotTemplateContent = z.output<
  typeof BotTemplateContentSchema
>;

export interface BotTemplateCatalogIssue {
  path: string;
  code: string;
  message: string;
}

export type BotTemplateContentResult =
  | { ok: true; content: CuratedBotTemplateContent; json: string }
  | { ok: false; issues: BotTemplateCatalogIssue[] };

/** The content as JSON with a fixed key order: what `contentHash` covers. */
export function canonicalBotTemplateContentJson(
  content: CuratedBotTemplateContent,
): string {
  const { linear, github, webhook } = content.suggestedTriggers;
  return JSON.stringify({
    name: content.name,
    description: content.description,
    glyph: {
      kind: 'icon',
      name: content.glyph.name,
      color: { kind: 'theme', key: content.glyph.color.key },
    },
    job: content.job,
    suggestedTriggers: {
      ...(linear === undefined ? {} : { linear }),
      ...(github === undefined ? {} : { github }),
      ...(webhook === undefined ? {} : { webhook }),
    },
    routines: content.routines.map((routine) => ({
      id: routine.id,
      name: routine.name,
      schedule: {
        kind: 'cron',
        expression: routine.schedule.expression,
        timezone: 'local',
      },
      prompt: routine.prompt,
    })),
  });
}

function plainProse(text: string): boolean {
  return (
    PROSE_TEXT.test(text) &&
    text.trim() === text &&
    !(text.match(TOKEN_RUN) ?? []).some((run) => /\d/.test(run)) &&
    !containsSecretMaterial(text)
  );
}

/**
 * Checks `value` as a template's content. Issue paths name schema fields and
 * list positions only, and messages are fixed text: a refusal never repeats
 * what it refused, an unknown field's name included.
 */
export function validateBotTemplateContent(
  value: unknown,
  basePath = 'template',
): BotTemplateContentResult {
  const at = (path: readonly PropertyKey[]): string =>
    [basePath, ...path.map(String)].filter(Boolean).join('.') || '(root)';
  const parsed = BotTemplateContentSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: at(issue.path),
        code: issue.code,
        message:
          issue.code === 'unrecognized_keys'
            ? 'Unknown field'
            : 'Invalid value',
      })),
    };
  }
  const content = parsed.data;
  const issues: BotTemplateCatalogIssue[] = [];
  const refuse = (path: PropertyKey[], code: string, message: string): void => {
    issues.push({ path: at(path), code, message });
  };

  if (!NAME_TEXT.test(content.name) || content.name.trim() !== content.name)
    refuse(['name'], 'not_plain_text', 'Use letters, digits and spaces');
  const proseFields: Array<[PropertyKey[], string]> = [
    [['description'], content.description],
    ...content.job.map((text, index): [PropertyKey[], string] => [
      ['job', index],
      text,
    ]),
    ...content.routines.flatMap(
      (routine, index): Array<[PropertyKey[], string]> => [
        [['routines', index, 'name'], routine.name],
        [['routines', index, 'prompt'], routine.prompt],
      ],
    ),
  ];
  for (const [path, text] of proseFields)
    if (!plainProse(text))
      refuse(
        path,
        'not_plain_text',
        'Use plain prose without addresses, links, paths, markup or tokens',
      );

  for (const source of SUGGESTED_SOURCES) {
    const kinds: readonly string[] | undefined =
      content.suggestedTriggers[source];
    const known: readonly string[] = BOT_TRIGGER_EVENT_KINDS[source];
    if (
      kinds !== undefined &&
      known.filter((kind) => kinds.includes(kind)).join() !== kinds.join()
    )
      refuse(
        ['suggestedTriggers', source],
        'invalid_order',
        'List each event once, in the Triggers tab order',
      );
  }

  const seen = new Set<string>();
  content.routines.forEach((routine, index) => {
    if (!ID.test(routine.id) || seen.has(routine.id))
      refuse(
        ['routines', index, 'id'],
        'invalid_id',
        'Use a unique lowercase slug',
      );
    seen.add(routine.id);
    if (!validateEmbeddedSharedAutomationCronTrigger(routine.schedule).ok)
      refuse(
        ['routines', index, 'schedule'],
        'invalid_schedule',
        'Use a valid recurring cron schedule',
      );
    if (
      !validateEmbeddedSharedAutomationPromptFields({
        prompt: routine.prompt,
        promptReferences: undefined,
        modelConfig: undefined,
        plugins: [],
      }).ok
    )
      refuse(['routines', index, 'prompt'], 'invalid_prompt', 'Invalid prompt');
  });

  const json = canonicalBotTemplateContentJson(content);
  if (
    new TextEncoder().encode(json).byteLength > BOT_TEMPLATE_CONTENT_MAX_BYTES
  )
    refuse([], 'too_large', 'Template content is too large');
  return issues.length > 0
    ? { ok: false, issues }
    : { ok: true, content, json };
}

/** What every catalog read returns per template. */
export interface CuratedBotTemplateSummary {
  key: string;
  content: CuratedBotTemplateContent;
  /** SHA-256 hex of `canonicalBotTemplateContentJson(content)`. */
  contentHash: string;
  /** Goes up only when the content changes; what a Bot's provenance records. */
  contentVersion: number;
  popular: boolean;
  sortOrder: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminCuratedBotTemplate extends Omit<
  CuratedBotTemplateSummary,
  'content'
> {
  /** As stored; admin reads do not re-validate it. */
  content: unknown;
  active: boolean;
  brands: Array<{ externalId: string; name: string; active: boolean | null }>;
  internalNotes: string | null;
}

export interface AdminCuratedBotTemplateListResponse {
  version: typeof BOT_TEMPLATE_CATALOG_API_VERSION;
  data: AdminCuratedBotTemplate[];
  nextCursor: string | null;
}

/**
 * A consumer page (desktop key or Portal session): only templates the
 * caller's brand sees, popular first, then `sortOrder`, then key. A stored
 * row that no longer passes the validator or its hash is left out.
 */
export interface CuratedBotTemplateListResponse {
  version: typeof BOT_TEMPLATE_CATALOG_API_VERSION;
  data: CuratedBotTemplateSummary[];
  nextCursor: string | null;
}
