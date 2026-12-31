import {
  CANOPY_HOST_EXECUTION_LIMITS,
  WORKER_PIPELINE_CHILD_AUTHORIZATIONS_MAX_ENTRIES,
  WORKER_PIPELINE_ENVIRONMENT_LIMITS,
  WORKER_PIPELINE_HOST_LAUNCH_LIMITS,
  WORKER_PIPELINE_HOST_PATH_MAX_LENGTH,
  WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
  WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES,
  WORKER_PIPELINE_MODEL_CATALOG_MAX_BYTES,
  WORKER_PIPELINE_PACKAGE_YAML_MAX_BYTES,
} from './host-execution';
import { utf8ByteLength } from './utf8-length';

export const WORKER_PIPELINE_LAUNCH_LIMIT_NAMES = [
  'launch_json',
  'launch_bytes',
  'launch_schema',
  'value_container',
  'value_name',
  'value_type',
  'value_number',
  'value_nul',
  'definition_bytes',
  'definition_depth',
  'env_count',
  'env_bytes',
  'env_entry',
  'process_env_count',
  'process_env_bytes',
  'process_env_entry',
  'secret_env_count',
  'secret_env_bytes',
  'secret_env_entry',
  'codex_env_count',
  'codex_env_bytes',
  'codex_env_entry',
  'inputs_count',
  'inputs_length',
  'input_length',
  'input_name',
  'event_text_bytes',
  'event_file_bytes',
  'path_length',
  'asset_paths_count',
  'package_folder',
  'package_yaml_bytes',
  'model_catalog_bytes',
  'model_aliases_count',
  'model_config',
  'model_alias_preferences',
  'plugin_preferences',
  'plugin_collections_count',
  'plugin_collections_bytes',
  'plugin_collection',
  'plugin_servers_count',
  'run_target',
  'preference_locator',
  'shared_source',
  'curated_source',
  'run_initiator',
  'agent_origin',
  'bot_mode_origins',
  'child_depth',
  'child_variants_count',
  'child_authorizations_count',
  'child_authorizations_bytes',
  'daemon_requests',
] as const;
export type WorkerPipelineLaunchLimitName =
  (typeof WORKER_PIPELINE_LAUNCH_LIMIT_NAMES)[number];

const KIB = 1024;
const MIB = 1024 * KIB;
const BYTE_RANGES = [
  [4 * KIB, 'up_to_4_kib'],
  [32 * KIB, '4_to_32_kib'],
  [256 * KIB, '32_to_256_kib'],
  [MIB, '256_kib_to_1_mib'],
  [2 * MIB, '1_to_2_mib'],
  [4 * MIB, '2_to_4_mib'],
  [8 * MIB, '4_to_8_mib'],
  [16 * MIB, '8_to_16_mib'],
  [32 * MIB, '16_to_32_mib'],
  [64 * MIB, '32_to_64_mib'],
  [Infinity, 'over_64_mib'],
] as const;
const ITEM_RANGES = [
  [64, 'up_to_64_items'],
  [256, '64_to_256_items'],
  [1024, '256_to_1024_items'],
  [4096, '1024_to_4096_items'],
  [Infinity, 'over_4096_items'],
] as const;
const RANGES = { bytes: BYTE_RANGES, items: ITEM_RANGES } as const;

export type WorkerPipelineLaunchLimitSize =
  | (typeof BYTE_RANGES)[number][1]
  | (typeof ITEM_RANGES)[number][1]
  | 'not_measured';
export const WORKER_PIPELINE_LAUNCH_LIMIT_SIZES: readonly WorkerPipelineLaunchLimitSize[] =
  [
    ...BYTE_RANGES.map(([, label]) => label),
    ...ITEM_RANGES.map(([, label]) => label),
    'not_measured',
  ];

export interface WorkerPipelineLaunchLimit {
  readonly name: WorkerPipelineLaunchLimitName;
  readonly size: WorkerPipelineLaunchLimitSize;
}

export function workerPipelineLaunchLimit(
  name: WorkerPipelineLaunchLimitName,
  measured?: number,
  unit: keyof typeof RANGES = 'bytes',
): WorkerPipelineLaunchLimit {
  if (measured === undefined) return { name, size: 'not_measured' };
  for (const [most, size] of RANGES[unit])
    if (measured <= most) return { name, size };
  return { name, size: 'not_measured' };
}

const hit = workerPipelineLaunchLimit;
type Entries = Readonly<Record<string, unknown>>;

function entriesOf(value: unknown): Entries {
  return typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function textBytes(value: unknown): number {
  return typeof value === 'string' ? utf8ByteLength(value) : 0;
}

function jsonBytes(value: unknown): number {
  return value === undefined ? 0 : utf8ByteLength(JSON.stringify(value));
}

const ENVIRONMENTS = {
  env: {
    limits: WORKER_PIPELINE_ENVIRONMENT_LIMITS,
    names: ['env_count', 'env_bytes', 'env_entry'],
  },
  processEnv: {
    limits: WORKER_PIPELINE_ENVIRONMENT_LIMITS,
    names: ['process_env_count', 'process_env_bytes', 'process_env_entry'],
  },
  secretEnv: {
    limits: CANOPY_HOST_EXECUTION_LIMITS,
    names: ['secret_env_count', 'secret_env_bytes', 'secret_env_entry'],
  },
  codexEnvironment: {
    limits: CANOPY_HOST_EXECUTION_LIMITS,
    names: ['codex_env_count', 'codex_env_bytes', 'codex_env_entry'],
  },
} as const;

export function workerPipelineEnvironmentLimit(
  kind: keyof typeof ENVIRONMENTS,
  environment: unknown,
): WorkerPipelineLaunchLimit {
  const {
    limits,
    names: [count, total, entry],
  } = ENVIRONMENTS[kind];
  const entries = Object.entries(entriesOf(environment));
  if (entries.length > limits.entries)
    return hit(count, entries.length, 'items');
  const bytes = entries.reduce(
    (sum, [key, value]) => sum + utf8ByteLength(key) + textBytes(value) + 2,
    0,
  );
  return bytes > limits.bytes ? hit(total, bytes) : hit(entry);
}

function inputsLimit(value: unknown): WorkerPipelineLaunchLimit {
  const limits = WORKER_PIPELINE_HOST_LAUNCH_LIMITS;
  const inputs = Object.entries(entriesOf(value));
  if (inputs.length > limits.inputs)
    return hit('inputs_count', inputs.length, 'items');
  let total = 0;
  for (const [name, text] of inputs) {
    if (name.length === 0 || name.length > limits.inputNameLength)
      return hit('input_name', utf8ByteLength(name));
    if (typeof text !== 'string') continue;
    if (text.length > limits.inputLength)
      return hit('input_length', text.length);
    total += text.length;
  }
  return total > limits.inputsLength
    ? hit('inputs_length', total)
    : hit('launch_schema');
}

function pluginCollectionsLimit(value: unknown): WorkerPipelineLaunchLimit {
  const limits = WORKER_PIPELINE_HOST_LAUNCH_LIMITS;
  const snapshots = Object.values(entriesOf(value));
  if (snapshots.length > limits.pluginCollections)
    return hit('plugin_collections_count', snapshots.length, 'items');
  const largest = snapshots.reduce<number>(
    (most, snapshot) => Math.max(most, jsonBytes(snapshot)),
    0,
  );
  const total = jsonBytes(value);
  return largest <= limits.preferencesBytes &&
    total > limits.pluginCollectionsBytes
    ? hit('plugin_collections_bytes', total)
    : hit('plugin_collection', largest);
}

const JSON_FIELDS: ReadonlyMap<PropertyKey, WorkerPipelineLaunchLimitName> =
  new Map([
    ['modelConfig', 'model_config'],
    ['modelAliasPreferences', 'model_alias_preferences'],
    ['pluginCollectionPreferences', 'plugin_preferences'],
    ['target', 'run_target'],
    ['pipelinePreferenceLocator', 'preference_locator'],
    ['sharedPipelineSource', 'shared_source'],
    ['curatedPipelineSource', 'curated_source'],
    ['initiator', 'run_initiator'],
    ['agentOrigin', 'agent_origin'],
    ['botModeOrigins', 'bot_mode_origins'],
  ]);

function fieldLimit(
  launch: Entries,
  path: readonly PropertyKey[],
): WorkerPipelineLaunchLimit {
  const [field] = path;
  if (typeof field !== 'string') return hit('launch_schema');
  const value = launch[field];
  const jsonField = JSON_FIELDS.get(field);
  if (jsonField) return hit(jsonField, jsonBytes(value));
  switch (field) {
    case 'pipeline': {
      const bytes = jsonBytes(value);
      return bytes > WORKER_PIPELINE_HOST_LAUNCH_LIMITS.definitionBytes
        ? hit('definition_bytes', bytes)
        : hit('definition_depth');
    }
    case 'env':
      return workerPipelineEnvironmentLimit('env', value);
    case 'codexEnvironment':
      return workerPipelineEnvironmentLimit(
        field,
        entriesOf(value)['environment'],
      );
    case 'inputs':
      return inputsLimit(value);
    case 'event': {
      const { planText, taskText } = entriesOf(value);
      const bytes = Math.max(textBytes(planText), textBytes(taskText));
      return bytes > WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES
        ? hit('event_text_bytes', bytes)
        : hit('launch_schema');
    }
    case 'pipelinePackage': {
      const bytes = textBytes(entriesOf(value)['rawPipeline']);
      return bytes > WORKER_PIPELINE_PACKAGE_YAML_MAX_BYTES
        ? hit('package_yaml_bytes', bytes)
        : hit('launch_schema');
    }
    case 'modelCatalog': {
      const bytes = Object.values(entriesOf(value)).reduce<number>(
        (sum, text) => sum + textBytes(text),
        0,
      );
      return bytes > WORKER_PIPELINE_MODEL_CATALOG_MAX_BYTES
        ? hit('model_catalog_bytes', bytes)
        : hit('launch_schema');
    }
    case 'modelAliasResolutions': {
      const count = Object.keys(entriesOf(value)).length;
      return count > WORKER_PIPELINE_HOST_LAUNCH_LIMITS.modelAliases
        ? hit('model_aliases_count', count, 'items')
        : hit('launch_schema');
    }
    case 'pluginCollectionSnapshots':
      return pluginCollectionsLimit(value);
  }
  const count = Object.keys(entriesOf(value)).length;
  if (
    field === 'assetPaths' &&
    count > WORKER_PIPELINE_HOST_LAUNCH_LIMITS.assetPaths
  )
    return hit('asset_paths_count', count, 'items');
  const leaf = path.reduce<unknown>(
    (parent, key) =>
      typeof key === 'string' ? entriesOf(parent)[key] : undefined,
    launch,
  );
  return typeof leaf === 'string' &&
    leaf.length > WORKER_PIPELINE_HOST_PATH_MAX_LENGTH
    ? hit('path_length', textBytes(leaf))
    : hit('launch_schema');
}

export function workerPipelineLaunchSchemaLimit(
  launch: unknown,
  issues: readonly { readonly path: readonly PropertyKey[] }[],
): WorkerPipelineLaunchLimit {
  return fieldLimit(entriesOf(launch), issues[0]?.path ?? []);
}

export function workerPipelineChildAuthorizationsLimit(
  authorizations: readonly unknown[],
): WorkerPipelineLaunchLimit | undefined {
  if (authorizations.length > WORKER_PIPELINE_CHILD_AUTHORIZATIONS_MAX_ENTRIES)
    return hit('child_authorizations_count', authorizations.length, 'items');
  const bytes = jsonBytes(
    authorizations.map((authorization) =>
      Object.fromEntries(
        Object.entries(entriesOf(authorization)).filter(
          ([, value]) => typeof value === 'string',
        ),
      ),
    ),
  );
  return bytes > WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES
    ? hit('child_authorizations_bytes', bytes)
    : undefined;
}
