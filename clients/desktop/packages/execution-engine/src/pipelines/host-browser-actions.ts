import * as yaml from 'js-yaml';
import { z } from 'zod/v4';
import { browserActionInputSchema } from '@canopy/agent-actions/families/browser/index';
import { presentInput, type HostInputParse } from './host-actions';

export const BROWSER_ACTIONS_ACTION = 'browser-actions';
export const BROWSER_ACTIONS_USES = `builtin/${BROWSER_ACTIONS_ACTION}`;

const browserStepActionTypeSchema = z.enum([
  'browser.open',
  'browser.navigate',
  'browser.wait_for',
  'browser.fill',
  'browser.type',
  'browser.upload_files',
  'browser.click',
  'browser.scroll',
  'browser.read_elements',
  'browser.screenshot',
]);

export const BROWSER_STEP_ACTION_TYPES = browserStepActionTypeSchema.options;

export type BrowserStepActionType = z.output<
  typeof browserStepActionTypeSchema
>;

type ParsedBrowserAction = z.output<typeof browserActionInputSchema>;

export type BrowserStepAction = Extract<
  ParsedBrowserAction,
  { type: BrowserStepActionType }
>;

export interface BrowserActionsInputs {
  sites: string[];
  actions: string;
  signedOutUrl?: string;
  signedOutLocator?: string;
}

export const BROWSER_ACTIONS_MAX = 100;
export const BROWSER_ACTIONS_JSON_MAX = 200_000;
export const BROWSER_ACTIONS_SITES_MAX = 50;
const BROWSER_ACTIONS_DEPTH_MAX = 16;
export const BROWSER_ACTIONS_SIGNAL_MAX = 2_000;

export const BROWSER_ACTIONS_LITERAL_INPUTS: ReadonlySet<string> = new Set([
  'sites',
  'actions',
  'signed_out_url',
  'signed_out_locator',
]);

const BROWSER_ACTIONS_OUTPUTS: readonly string[] = [
  'results',
  'read_back',
  'read_text',
  'read_link',
  'final_url',
  'screenshots_dir',
];

export function emptyBrowserActionsOutputs(): Record<string, string> {
  return Object.fromEntries(BROWSER_ACTIONS_OUTPUTS.map((name) => [name, '']));
}

const REFUSED_FIELDS: Readonly<Record<string, string>> = {
  ref: 'refs come from a snapshot the step doesn\'t take; use "locator"',
  browserId: 'the step always uses its own tab',
  expectedRuntimeGeneration: 'the step always uses its own tab',
  selection: "the step uses the Bot's or the task's own browser profile",
  handoff: 'nobody is watching the tab',
  actionId: 'the step gives each action its own ID',
  chooserId: 'use "locator" for the file field',
  download: 'the step has no download actions',
  upload: 'browser.upload_files already waits for its files',
  saveToAttachments: 'screenshots are saved with the run',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainTree(root: unknown): boolean {
  const seen = new Set<unknown>();
  const queue = [{ value: root, depth: 0 }];
  let size = 0;
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const { value, depth } = next;
    size += typeof value === 'string' ? value.length : 1;
    if (typeof value !== 'object' || value === null) {
      if (size > BROWSER_ACTIONS_JSON_MAX) return false;
      continue;
    }
    if (seen.has(value) || depth > BROWSER_ACTIONS_DEPTH_MAX) return false;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      size += key.length;
      queue.push({ value: item, depth: depth + 1 });
    }
    if (size > BROWSER_ACTIONS_JSON_MAX) return false;
  }
  return true;
}

function parseActionList(raw: string): unknown[] | null {
  if (raw.length > BROWSER_ACTIONS_JSON_MAX) return null;
  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.CORE_SCHEMA });
  } catch (error) {
    if (error instanceof yaml.YAMLException || error instanceof RangeError)
      return null;
    throw error;
  }
  return Array.isArray(parsed) && isPlainTree(parsed) ? parsed : null;
}

function fillStrings(
  value: unknown,
  interpolate: (text: string) => string,
): unknown {
  if (typeof value === 'string') return interpolate(value);
  if (Array.isArray(value))
    return value.map((item: unknown) => fillStrings(item, interpolate));
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      fillStrings(item, interpolate),
    ]),
  );
}

const WHOLE_EXPRESSION = /^\s*\$\{\{(?:(?!\}\}).)*\}\}\s*$/s;

function scalarOf(text: string, expected: unknown): unknown {
  const value = text.trim();
  if (expected === 'boolean')
    return value === 'true' ? true : value === 'false' ? false : text;
  return expected === 'number' && value !== '' && Number.isFinite(Number(value))
    ? Number(value)
    : text;
}

function withScalarAt(
  filled: unknown,
  written: unknown,
  path: readonly PropertyKey[],
  expected: unknown,
): unknown {
  const [key, ...rest] = path;
  if (key === undefined)
    return typeof filled === 'string' &&
      typeof written === 'string' &&
      WHOLE_EXPRESSION.test(written)
      ? scalarOf(filled, expected)
      : filled;
  if (Array.isArray(filled) && Array.isArray(written))
    return filled.map((item: unknown, index) =>
      index === key ? withScalarAt(item, written[index], rest, expected) : item,
    );
  if (!isPlainObject(filled) || !isPlainObject(written)) return filled;
  return Object.fromEntries(
    Object.entries(filled).map(([name, item]) => [
      name,
      name === key ? withScalarAt(item, written[name], rest, expected) : item,
    ]),
  );
}

function withTypedExpressions(filled: unknown, written: unknown): unknown {
  const parsed = browserActionInputSchema.safeParse(filled);
  if (parsed.success) return filled;
  return parsed.error.issues.reduce<unknown>((entry, issue) => {
    if (issue.code === 'invalid_type')
      return withScalarAt(entry, written, issue.path, issue.expected);
    return issue.code === 'invalid_value' &&
      issue.values.every((value) => typeof value === 'boolean')
      ? withScalarAt(entry, written, issue.path, 'boolean')
      : entry;
  }, filled);
}

export function interpolateBrowserActions(
  raw: string,
  interpolate: (text: string) => string,
): string {
  const list = parseActionList(raw);
  if (list === null || list.length > BROWSER_ACTIONS_MAX) return raw;
  let size = 0;
  const fill = (text: string): string => {
    if (size > BROWSER_ACTIONS_JSON_MAX) return text;
    const value = interpolate(text);
    size += value.length;
    return value;
  };
  const filled = list.map((entry) =>
    isPlainObject(entry)
      ? Object.fromEntries(
          Object.entries(entry).map(([key, value]) => [
            key,
            key === 'type' ? value : fillStrings(value, fill),
          ]),
        )
      : entry,
  );
  return JSON.stringify(
    size > BROWSER_ACTIONS_JSON_MAX
      ? filled
      : filled.map((entry, index) =>
          isPlainObject(entry)
            ? withTypedExpressions(entry, list[index])
            : entry,
        ),
  );
}

function refuse(message: string): { ok: false; message: string } {
  return { ok: false, message: `browser-actions ${message}` };
}

function hasExpression(value: string): boolean {
  return value.includes('${{');
}

export function parseBrowserSite(value: string): string | null {
  const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `https://${value}`;
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname.includes('*')
  )
    return null;
  return url.origin;
}

export function browserSiteOf(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' || parsed.protocol === 'http:'
    ? parsed.origin
    : null;
}

export function parseBrowserSites(
  raw: string | undefined,
): HostInputParse<string[]> {
  if (raw === undefined)
    return refuse('requires "sites", the sites the step may visit');
  if (hasExpression(raw))
    return refuse(
      '"sites" must be written in the workflow; it can\'t come from an expression',
    );
  const entries = raw
    .split(/[\n,]/)
    .map((entry) => entry.trim().replace(/^-\s+/, ''))
    .filter((entry) => entry !== '');
  const sites = new Set<string>();
  for (const entry of entries) {
    const site = parseBrowserSite(entry);
    if (site === null)
      return refuse(
        `"sites" entry "${entry}" must be one site, such as example.com or https://app.example.com, with no path or wildcard`,
      );
    sites.add(site);
    if (sites.size > BROWSER_ACTIONS_SITES_MAX)
      return refuse(`"sites" takes at most ${BROWSER_ACTIONS_SITES_MAX} sites`);
  }
  return sites.size === 0
    ? refuse('requires "sites", the sites the step may visit')
    : { ok: true, value: [...sites] };
}

function isBrowserStepAction(
  action: ParsedBrowserAction,
): action is BrowserStepAction {
  return BROWSER_STEP_ACTION_TYPES.some((type) => type === action.type);
}

function refusedField(entry: Record<string, unknown>): string | null {
  for (const [field, reason] of Object.entries(REFUSED_FIELDS))
    if (entry[field] !== undefined) return `can't set "${field}": ${reason}`;
  if (
    entry.type === 'browser.upload_files' &&
    Array.isArray(entry.files) &&
    entry.files.some((file) => !isPlainObject(file) || file.path === undefined)
  )
    return 'takes files from the workspace only, as { path }';
  return null;
}

function parseAction(
  entry: unknown,
  index: number,
): HostInputParse<BrowserStepAction> {
  const which = `action ${index + 1}`;
  if (!isPlainObject(entry))
    return refuse(`${which} must be a browser action with a "type"`);
  if (!BROWSER_STEP_ACTION_TYPES.some((type) => type === entry.type))
    return refuse(
      `${which} has a type the step doesn't run. Use one of: ${BROWSER_STEP_ACTION_TYPES.join(', ')}`,
    );
  const refused = refusedField(entry);
  if (refused !== null) return refuse(`${which} ${refused}`);
  const parsed = browserActionInputSchema.safeParse(entry);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join('.') ?? '';
    return refuse(
      `${which} isn't valid${field === '' ? '' : ` at "${field}"`}: ${issue?.message ?? 'check its fields'}`,
    );
  }
  const action = parsed.data;
  if (!isBrowserStepAction(action))
    return refuse(`${which} has a type the step doesn't run`);
  if (action.type === 'browser.open' || action.type === 'browser.navigate') {
    if (action.url === undefined)
      return refuse(`${which} needs the "url" to visit`);
    if (browserSiteOf(action.url) === null)
      return refuse(`${which} needs a full http or https "url"`);
  }
  return { ok: true, value: action };
}

export function parseBrowserStepActions(
  raw: string,
): HostInputParse<BrowserStepAction[]> {
  if (raw.length > BROWSER_ACTIONS_JSON_MAX)
    return refuse(
      `"actions" must be at most ${BROWSER_ACTIONS_JSON_MAX} characters`,
    );
  const list = parseActionList(raw);
  if (list === null)
    return refuse(
      '"actions" must be a YAML or JSON list written in the workflow, without anchors or aliases; expressions can fill the values inside it',
    );
  if (list.length === 0 || list.length > BROWSER_ACTIONS_MAX)
    return refuse(`"actions" takes 1 to ${BROWSER_ACTIONS_MAX} actions`);
  const actions: BrowserStepAction[] = [];
  for (const [index, entry] of list.entries()) {
    const parsed = parseAction(entry, index);
    if (!parsed.ok) return parsed;
    actions.push(parsed.value);
  }
  const first = actions[0];
  return first?.type === 'browser.open' || first?.type === 'browser.navigate'
    ? { ok: true, value: actions }
    : refuse('must start with browser.open or browser.navigate');
}

function parseSignal(
  inputs: Record<string, string | undefined>,
  name: 'signed_out_url' | 'signed_out_locator',
): HostInputParse<string | undefined> {
  const value = presentInput(inputs, name);
  if (value === undefined) return { ok: true, value: undefined };
  if (hasExpression(value))
    return refuse(
      `"${name}" must be written in the workflow; it can't come from an expression`,
    );
  return value.length > BROWSER_ACTIONS_SIGNAL_MAX
    ? refuse(
        `"${name}" must be at most ${BROWSER_ACTIONS_SIGNAL_MAX} characters`,
      )
    : { ok: true, value };
}

export function parseBrowserActionsInputs(
  inputs: Record<string, string | undefined>,
): HostInputParse<BrowserActionsInputs> {
  const sites = parseBrowserSites(presentInput(inputs, 'sites'));
  if (!sites.ok) return sites;
  const raw = presentInput(inputs, 'actions');
  if (raw === undefined) return refuse('requires "actions"');
  const actions = parseBrowserStepActions(raw);
  if (!actions.ok) return actions;
  const signedOutUrl = parseSignal(inputs, 'signed_out_url');
  if (!signedOutUrl.ok) return signedOutUrl;
  const signedOutLocator = parseSignal(inputs, 'signed_out_locator');
  if (!signedOutLocator.ok) return signedOutLocator;
  return {
    ok: true,
    value: {
      sites: sites.value,
      actions: JSON.stringify(actions.value),
      ...(signedOutUrl.value !== undefined && {
        signedOutUrl: signedOutUrl.value,
      }),
      ...(signedOutLocator.value !== undefined && {
        signedOutLocator: signedOutLocator.value,
      }),
    },
  };
}
