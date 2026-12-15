// ---------------------------------------------------------------------------
// Static feature-flag values for runtimes without LaunchDarkly (CAN-7958).
//
// Precedence, highest first: the E2E harness overrides in each flag helper,
// LaunchDarkly when `LAUNCHDARKLY_SDK_KEY` is set, `CANOPY_FLAGS_FILE`, the
// self-host defaults (`apps/web/config/selfhost-flags.json`, only under
// `CANOPY_WEB_PROFILE=selfhost`), then the protocol's LaunchDarkly-disabled
// defaults. With an SDK key none of this is consulted.
//
// Static values apply to every user and organization; there is no targeting.
// The file is read and validated once per process. A failed load throws on
// every call and is never cached, so a typo cannot silently leave a flag at
// its default. Loaded by Next and by the esbuild worker and boot bundles, so
// it stays free of `server-only`, the logger and `@/` aliases.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isLabsExperimentAvailability } from '@canopy/protocol/experiments';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import SELFHOST_FLAG_DEFAULTS from '../../../config/selfhost-flags.json';

export type StaticFlagValue = boolean | number | string;
export type StaticFlagValues = ReadonlyMap<string, StaticFlagValue>;
type EnvSource = Record<string, string | undefined>;

const FLAGS_FILE_ENV = 'CANOPY_FLAGS_FILE';

/**
 * Flag keys removed from both registries once they were fully rolled out.
 * An operator's `CANOPY_FLAGS_FILE` may still name one: it loads with the key
 * skipped and a boot-check warning, instead of refusing to start. The
 * reviewed self-host defaults still reject them, so a stale entry there is
 * caught. Never list a registered key here.
 */
export const RETIRED_FLAG_KEYS: ReadonlySet<string> = new Set([
  'canopy-invite-links-enabled',
  'canopy-curated-plugin-catalog-enabled',
  'canopy-notification-campaign-config-enabled',
  'canopy-web-mcp-server',
  'canopy-web-mcp-remote-control',
  'canopy-web-own-key-compute-allowance',
  'canopy-web-cloud-conversation-v2-adoption',
  // Client flags fully rolled out (Remote Control protocol 32).
  'canopy-desktop-pr-split',
  'canopy-shared-custom-agents',
  'canopy-desktop-cursor-harness',
  'canopy-desktop-cursor-harness-released',
  'canopy-desktop-copilot-harness',
  'canopy-desktop-copilot-harness-released',
  'canopy-desktop-opencode-harness',
  'canopy-desktop-opencode-harness-released',
  'canopy-desktop-antigravity-harness',
  'canopy-desktop-start-page',
  'canopy-desktop-account-proxy',
  'canopy-desktop-skill-suggestions',
  'canopy-desktop-workspace-code-graph',
  'canopy-ai-gateway-settings-enabled',
  'canopy-shared-agent-secret-requests',
  'canopy-shared-space-notification-settings',
  'canopy-voice-features',
  'canopy-desktop-shared-automations-workflow-form',
  'canopy-shared-release-notes-enabled',
  'canopy-shared-mcp-account-connections',
  'canopy-activation-journey-enabled',
  'canopy-desktop-telegram-orchestrator-requests',
  'canopy-desktop-discord-orchestrator-requests',
  'canopy-desktop-labs-orchestrator-page',
  'canopy-guest-mode-enabled',
  'canopy-cloud-agents',
  'canopy-shared-org-projects-enabled',
  'canopy-shared-artifacts',
  'canopy-desktop-external-agents-menu',
  'canopy-web-core-client',
  // Client flags with no readers left (Remote Control protocol 32).
  'canopy-cloud-durable-terminals',
  'canopy-desktop-daemon-files-reads',
  'canopy-desktop-labs-daemon-files-reads',
  'canopy-desktop-labs-daemon-terminals',
  'canopy-desktop-labs-daemon-code-graph',
  'canopy-desktop-labs-daemon-scripts',
  'canopy-desktop-labs-daemon-pipelines',
  'canopy-desktop-labs-overview-page',
  'canopy-desktop-labs-kanban-page',
  'canopy-desktop-labs-activity-card',
  'canopy-desktop-labs-minimal-layout',
  'canopy-desktop-labs-comet-spinners',
  'canopy-desktop-labs-chat-tab-previews',
  'canopy-desktop-labs-subagents-view',
  'canopy-desktop-labs-archived-chats-card',
  'canopy-desktop-labs-compact-queue',
  'canopy-desktop-labs-proxy-account-cards',
  'canopy-desktop-labs-pr-hover-cards',
  'canopy-desktop-labs-smooth-streaming',
  'canopy-shared-claude-model-fable5',
  // Retired with the old Slack tables (CAN-9015).
  'canopy-web-slack-channel-tables',
  // Several AI gateways per owner ship without a gate (CAN-10010).
  'canopy-shared-multiple-ai-gateways',
  // Retired with whole-workspace sharing (CAN-10121).
  'canopy-desktop-shared-containers',
  'canopy-shared-container-external-sharing',
]);

export class FlagsFileError extends Error {
  override readonly name = 'FlagsFileError';
  constructor(
    readonly source: string,
    readonly problems: readonly string[],
  ) {
    super(`${source} is invalid: ${problems.join('; ')}`);
  }
}

/** Every registered flag key with its LaunchDarkly-disabled default. */
export function registeredFlagDefaults(): ReadonlyMap<string, StaticFlagValue> {
  const defaults = new Map<string, StaticFlagValue>();
  for (const flag of Object.values(CLIENT_FEATURE_FLAGS)) {
    defaults.set(flag.key, flag.launchDarklyDisabledDefaultValue);
  }
  for (const flag of Object.values(SERVER_ONLY_FEATURE_FLAGS)) {
    defaults.set(flag.key, flag.launchDarklyDisabledDefaultValue);
  }
  return defaults;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function valueProblem(
  key: string,
  value: unknown,
  registryDefault: StaticFlagValue,
): string | null {
  if (value === null) return `${key} is null`;
  if (
    typeof registryDefault === 'string' &&
    isLabsExperimentAvailability(registryDefault)
  ) {
    return isLabsExperimentAvailability(value)
      ? null
      : `${key} must be "hidden", "offered" or "on"`;
  }
  if (typeof value !== typeof registryDefault) {
    return `${key} must be a ${typeof registryDefault}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return `${key} must be a finite number`;
  }
  return null;
}

function parseStaticFlagValuesWithRetired(
  input: unknown,
  source: string,
  skipRetired: boolean,
): { values: StaticFlagValues; retired: readonly string[] } {
  if (!isPlainObject(input)) {
    throw new FlagsFileError(source, ['the top level must be a JSON object']);
  }
  const defaults = registeredFlagDefaults();
  const problems: string[] = [];
  const retired: string[] = [];
  const values = new Map<string, StaticFlagValue>();
  for (const [key, value] of Object.entries(input)) {
    const registryDefault = defaults.get(key);
    if (registryDefault === undefined) {
      if (skipRetired && RETIRED_FLAG_KEYS.has(key)) retired.push(key);
      else problems.push(`${key} is not a registered flag`);
      continue;
    }
    const problem = valueProblem(key, value, registryDefault);
    if (problem !== null) {
      problems.push(problem);
      continue;
    }
    if (
      typeof value === 'boolean' ||
      typeof value === 'number' ||
      typeof value === 'string'
    ) {
      values.set(key, value);
    }
  }
  if (problems.length > 0) throw new FlagsFileError(source, problems);
  return { values, retired };
}

/**
 * Validates a flat JSON object of flag values against both registries. An
 * unknown key, a retired one included, a wrong type, a null or a non-object
 * top level throws. Problems name keys and expected types, never a value.
 */
export function parseStaticFlagValues(
  input: unknown,
  source: string,
): StaticFlagValues {
  return parseStaticFlagValuesWithRetired(input, source, false).values;
}

/**
 * Reads and validates the flags file at `path`, which must be absolute.
 * Unlike the self-host defaults, a retired key is skipped and reported.
 */
function readFlagsFile(path: string): {
  values: StaticFlagValues;
  retired: readonly string[];
} {
  if (!isAbsolute(path)) {
    throw new FlagsFileError(FLAGS_FILE_ENV, ['must be an absolute path']);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const reason =
      error instanceof SyntaxError ? 'is not valid JSON' : 'cannot be read';
    throw new FlagsFileError(FLAGS_FILE_ENV, [`the file ${reason}`]);
  }
  return parseStaticFlagValuesWithRetired(parsed, FLAGS_FILE_ENV, true);
}

/**
 * Reads and validates `path`, which must be absolute. A retired key is
 * skipped; {@link flagsFileFindings} reports it.
 */
export function loadFlagsFile(path: string): StaticFlagValues {
  return readFlagsFile(path).values;
}

let selfhostDefaults: StaticFlagValues | null = null;

/** The reviewed self-host defaults, embedded in every bundle. */
export function selfhostFlagDefaults(): StaticFlagValues {
  selfhostDefaults ??= parseStaticFlagValues(
    SELFHOST_FLAG_DEFAULTS,
    'config/selfhost-flags.json',
  );
  return selfhostDefaults;
}

let fileCache: { path: string; values: StaticFlagValues } | null = null;

function flagsFilePath(env: EnvSource): string | undefined {
  const value = env[FLAGS_FILE_ENV]?.trim();
  return value ? value : undefined;
}

function hasSdkKey(env: EnvSource): boolean {
  return Boolean(env.LAUNCHDARKLY_SDK_KEY?.trim());
}

function isSelfhost(env: EnvSource): boolean {
  return env.CANOPY_WEB_PROFILE?.trim() === 'selfhost';
}

/**
 * Whether static values answer flag reads: no SDK key, and either the
 * self-host profile or a flags file. Under `hosted` with neither, every flag
 * keeps its protocol default and reports `not_configured`, as before.
 */
export function staticLayerActive(env: EnvSource = process.env): boolean {
  return (
    !hasSdkKey(env) && (isSelfhost(env) || flagsFilePath(env) !== undefined)
  );
}

function fileValues(env: EnvSource): StaticFlagValues | null {
  const path = flagsFilePath(env);
  if (path === undefined) return null;
  if (fileCache?.path === path) return fileCache.values;
  const values = loadFlagsFile(path);
  fileCache = { path, values };
  return values;
}

/**
 * The static value for `key`, or undefined when neither the flags file nor
 * the self-host defaults set it (the caller then uses the protocol default)
 * or the static layer is not in effect. Throws when the flags file is
 * unusable.
 */
export function staticFlagValue(
  key: string,
  env: EnvSource = process.env,
): StaticFlagValue | undefined {
  if (!staticLayerActive(env)) return undefined;
  const fromFile = fileValues(env)?.get(key);
  if (fromFile !== undefined) return fromFile;
  return isSelfhost(env) ? selfhostFlagDefaults().get(key) : undefined;
}

/**
 * Loads the flags file now, so an unusable one stops startup instead of the
 * first flag read. A no-op when the static layer is not in effect.
 */
export function assertStaticFlagsLoadable(env: EnvSource = process.env): void {
  if (!staticLayerActive(env)) return;
  fileValues(env);
  if (isSelfhost(env)) selfhostFlagDefaults();
}

/**
 * Boot-check findings for the flags file: `error` when it is set, would be
 * used, and is unusable; `warning` when an SDK key makes it ignored, or when
 * it names retired keys (named, never their values).
 */
export function flagsFileFindings(env: EnvSource = process.env): {
  errors: readonly string[];
  warnings: readonly string[];
} {
  const path = flagsFilePath(env);
  if (path === undefined) return { errors: [], warnings: [] };
  if (hasSdkKey(env)) {
    return {
      errors: [],
      warnings: ['is ignored because LAUNCHDARKLY_SDK_KEY is set'],
    };
  }
  try {
    const { retired } = readFlagsFile(path);
    return {
      errors: [],
      warnings:
        retired.length === 0
          ? []
          : [
              `names retired flags, whose settings have no effect and can be removed: ${retired.join(', ')}`,
            ],
    };
  } catch (error) {
    if (error instanceof FlagsFileError) {
      return { errors: error.problems, warnings: [] };
    }
    throw error;
  }
}
