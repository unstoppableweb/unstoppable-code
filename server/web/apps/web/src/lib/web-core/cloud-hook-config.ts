// ---------------------------------------------------------------------------
// A cloud worktree's hooks (CAN-6882, plan CP-48): what a hook trigger runs,
// read from the worktree's root repository's project configuration file
// (`canopy.json` and its brand variants), as desktop reads a project's
// hooks from its checkout.
//
// - The file is read at the head the web recorded for the worktree, else its
//   base: the commit a project workflow of the same run is read from
//   (`cloud-run-project-definitions.ts`), so a hook and its workflow come
//   from one snapshot.
// - Only the `project` scope (a trigger's bare name under `hooks`) applies.
// - The cloud runs workflow actions only. A chat or command action is kept
//   as a skipped action, so its firing records it.
// - A workflow action names a definition the cloud serves: a curated one
//   (`curated:<key>`), a project one (`project--<path>`), or a shared one a
//   `bundled` action names by its stored id. A bundled or local workflow
//   ships only with the desktop, so its action is refused.
// - Inputs take the `{{<PREFIX>_<NAME>}}` values the cloud knows, as desktop
//   interpolates them; one that names a value the cloud doesn't have (a
//   local file path) is left empty, and an input that was only such a
//   placeholder is dropped.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { WEB_BRANDS } from '@canopy/brand/web';
import {
  isHookTriggerName,
  type HookTriggerName,
} from '@canopy/protocol/hook-triggers';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import {
  PROJECT_DEFINITION_PREFIX,
  projectDefinitionPath,
} from './cloud-run-definitions';
import type { CloudRunProjectFileSource } from './cloud-run-project-definitions';

/** The project configuration file names the web brands use, primary first. */
export const CLOUD_HOOK_CONFIG_FILE_NAMES: readonly string[] = [
  ...new Set(WEB_BRANDS.flatMap((brand) => brand.storage.configFileNames)),
];

/** The environment variable prefixes the web brands use, primary first. */
const CLOUD_HOOK_ENV_PREFIXES: readonly string[] = [
  ...new Set(WEB_BRANDS.flatMap((brand) => brand.environment.prefixes)),
];

/** The largest configuration file a firing reads. */
export const CLOUD_HOOK_CONFIG_MAX_BYTES = 512 * 1024;
/** The most actions one trigger runs, as the portable config allows. */
export const CLOUD_HOOK_ACTIONS_MAX = 50;

const CURATED_PREFIX = 'curated:';
const SHARED_PREFIX = 'shared:';

/** A workflow action's start, frozen when its event fired. */
export interface CloudHookLaunch {
  readonly definitionId: string;
  readonly inputs: Readonly<Record<string, string>>;
}

/** One action of a hook, as the cloud runs it. */
export type CloudHookAction =
  | {
      readonly kind: 'pipeline';
      /** Null when the action names nothing the cloud runs. */
      readonly definitionId: string | null;
      /** The action's own source and id, for the refusal's message. */
      readonly label: string;
      readonly inputs: Readonly<Record<string, string>>;
      readonly allowConcurrency: boolean;
    }
  | { readonly kind: 'unsupported'; readonly type: 'chat' | 'command' };

const PipelineActionSchema = z.looseObject({
  type: z.literal('pipeline'),
  source: z.enum(['bundled', 'local', 'project', 'curated']),
  id: z.string().trim().min(1).max(1024),
  inputs: z.record(z.string(), z.unknown()).optional(),
  allowPipelineConcurrency: z.unknown().optional(),
});

const OtherActionSchema = z.looseObject({
  type: z.enum(['chat', 'command']),
});

const ConfigSchema = z.looseObject({
  hooks: z.record(z.string(), z.unknown()).optional(),
});

/**
 * The cloud definition a workflow action names, or null when it names one
 * only the desktop has.
 */
export function cloudHookDefinitionId(action: {
  readonly source: 'bundled' | 'local' | 'project' | 'curated';
  readonly id: string;
}): string | null {
  switch (action.source) {
    case 'curated': {
      if (!action.id.startsWith(CURATED_PREFIX)) return null;
      return isCuratedCatalogKey(action.id.slice(CURATED_PREFIX.length))
        ? action.id
        : null;
    }
    case 'project': {
      const id = `${PROJECT_DEFINITION_PREFIX}${action.id.replace(/^\/+/, '')}`;
      return projectDefinitionPath(id) === null ? null : id;
    }
    case 'bundled':
      // A bundled action may name a stored shared definition by its id.
      return action.id.startsWith(SHARED_PREFIX) ? action.id : null;
    case 'local':
      return null;
  }
}

function stringInputs(
  value: Record<string, unknown> | undefined,
): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value ?? {})) {
    const key = rawKey.trim();
    if (key.length === 0 || typeof rawValue !== 'string') continue;
    inputs[key] = rawValue;
  }
  return inputs;
}

function parseAction(value: unknown): CloudHookAction | null {
  const pipeline = PipelineActionSchema.safeParse(value);
  if (pipeline.success) {
    const action = pipeline.data;
    return {
      kind: 'pipeline',
      definitionId: cloudHookDefinitionId(action),
      label: `${action.source}/${action.id}`,
      inputs: stringInputs(action.inputs),
      // Only the literal `true` allows it, as on desktop.
      allowConcurrency: action.allowPipelineConcurrency === true,
    };
  }
  const other = OtherActionSchema.safeParse(value);
  if (other.success) return { kind: 'unsupported', type: other.data.type };
  return null;
}

/**
 * The actions `triggerName` runs in a configuration file's text: an empty
 * list when it names none, null when the file isn't a configuration the
 * hooks can be read from.
 */
export function cloudHookActionsFor(
  text: string,
  triggerName: HookTriggerName,
): CloudHookAction[] | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const config = ConfigSchema.safeParse(json);
  if (!config.success) return null;
  const listed = Object.entries(config.data.hooks ?? {}).find(
    ([name]) => name.trim() === triggerName,
  )?.[1];
  if (!Array.isArray(listed)) return [];
  const actions: CloudHookAction[] = [];
  for (const value of listed.slice(0, CLOUD_HOOK_ACTIONS_MAX)) {
    const action = parseAction(value);
    if (action !== null) actions.push(action);
  }
  return actions;
}

/** Whether `value` is a trigger a cloud hook can fire for. */
export function isCloudHookTrigger(value: string): value is HookTriggerName {
  return isHookTriggerName(value);
}

/** What a firing knows about its event, for its actions' inputs. */
export interface CloudHookTemplateFacts {
  readonly projectId: string;
  readonly worktreeName: string | null;
  readonly pullRequest?: {
    readonly repository: string;
    readonly number: number;
    readonly url: string;
    readonly branch: string;
    readonly baseBranch: string;
  };
  readonly precommit?: {
    readonly error: string;
    readonly commitMessage: string;
  };
}

/** The values each `<PREFIX>_<NAME>` placeholder takes; unknown ones stay empty. */
export function cloudHookTemplateValues(
  facts: CloudHookTemplateFacts,
): Readonly<Record<string, string>> {
  const pullRequest = facts.pullRequest;
  const [repoOwner = '', repoName = ''] =
    pullRequest?.repository.split('/') ?? [];
  const bySuffix: Record<string, string> = {
    // A local path has no meaning in the cloud.
    WORKTREE_DATA_DIR: '',
    PR_CURRENT_FILE: '',
    PR_PREV_FILE: '',
    WORKSPACE_ID: facts.projectId,
    WORKTREE_NAME: facts.worktreeName ?? '',
    WORKTREE_PRECOMMIT_FAILURE_ERROR: facts.precommit?.error ?? '',
    WORKTREE_PRECOMMIT_FAILURE_COMMIT_MESSAGE:
      facts.precommit?.commitMessage ?? '',
    WORKSPACE_CHILD_REPO_ID: '',
    PR_BRANCH: pullRequest?.branch ?? '',
    PR_BASE_BRANCH: pullRequest?.baseBranch ?? '',
    PR_REPO_NAME: repoName,
    PR_REPO_OWNER: repoOwner,
    PR_NUMBER: pullRequest === undefined ? '' : String(pullRequest.number),
    PR_ID: pullRequest === undefined ? '' : String(pullRequest.number),
    PR_URL: pullRequest?.url ?? '',
    PR_QUEUE_ENTRY_ID: '',
    PR_QUEUE_REMOVAL_REASON: '',
  };
  const values: Record<string, string> = {};
  for (const prefix of CLOUD_HOOK_ENV_PREFIXES)
    for (const [suffix, value] of Object.entries(bySuffix))
      values[`${prefix}_${suffix}`] ??= value;
  return values;
}

const PLACEHOLDER = /\{\{\s*([A-Z0-9_]+)\s*\}\}/g;

/**
 * An action's inputs with its placeholders filled in: an unknown placeholder
 * stays as written, so a typo shows, and an input that was only placeholders
 * the cloud has no value for is dropped, as desktop drops one.
 */
export function interpolateCloudHookInputs(
  inputs: Readonly<Record<string, string>>,
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(inputs)) {
    const value = raw.replace(PLACEHOLDER, (match, name: string) =>
      Object.hasOwn(values, name) ? (values[name] ?? '') : match,
    );
    const placeholderOnly =
      raw.trim().length > 0 && raw.replace(PLACEHOLDER, '').trim().length === 0;
    if (value.length === 0 && placeholderOnly) continue;
    result[key] = value;
  }
  return result;
}

/**
 * The actions `triggerName` runs on a worktree: its root repository's
 * configuration file at the worktree's recorded head, the first of the
 * brands' file names it holds. None when it holds none; null when the file
 * isn't one the hooks can be read from.
 */
export async function readCloudHookActions(
  source: CloudRunProjectFileSource,
  worktree: { readonly userId: number; readonly worktreeId: string },
  triggerName: HookTriggerName,
): Promise<CloudHookAction[] | null> {
  const head = await source.worktreeHead(worktree.userId, worktree.worktreeId);
  if (head === null) return [];
  for (const fileName of CLOUD_HOOK_CONFIG_FILE_NAMES) {
    const bytes = await source.file(
      worktree.userId,
      head.repository,
      fileName,
      head.commitSha,
    );
    if (bytes === null) continue;
    if (bytes.byteLength > CLOUD_HOOK_CONFIG_MAX_BYTES) return null;
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
    return cloudHookActionsFor(text, triggerName);
  }
  return [];
}
