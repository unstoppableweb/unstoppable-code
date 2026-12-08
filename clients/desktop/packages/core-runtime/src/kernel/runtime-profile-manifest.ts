import {
  WORKER_GIT_FACT_QUERY_DEFINITIONS,
  CANOPY_QUERY_DEFINITIONS,
  CANOPY_INSTRUCTION_DEFINITIONS,
  CANOPY_STREAM_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
  CORE_VAULT_QUERY_DEFINITIONS,
  CORE_VAULT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_W5_RECOVERY_INSTRUCTIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  CORE_WORKTREE_RESIDUE_QUERY_DEFINITIONS,
  WORKER_CODE_GRAPH_STREAM_DEFINITIONS,
  WORKER_SCRIPT_STREAM_DEFINITIONS,
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_QUERY_DEFINITIONS,
  WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
  WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
  WORKER_TERMINAL_STREAM_DEFINITIONS,
  type CanopyInstructionDefinitionMap,
  type CanopyOperationPlacement,
  type CanopyQueryDefinitionMap,
  type CanopyStreamDefinitionMap,
  type CoreRuntimeManifestOperation,
} from '@canopy/protocol/canopy-core';
import type { CanopyRuntimeProfile } from '../runtime/types';
import {
  RUNTIME_PROFILE_ACCESS_MODES,
  RUNTIME_PROFILE_AUTHORITY_ONLY,
  RUNTIME_PROFILE_DOMAINS,
} from './runtime-profile-policy.generated';

export const RUNTIME_PRINCIPALS = [
  'interface',
  'owning-core',
  'delegating-primary',
  'migration-launcher',
] as const;
export type RuntimePrincipal = (typeof RUNTIME_PRINCIPALS)[number];
export type RuntimeOperationKind = 'query' | 'instruction' | 'stream';

const CATALOG = {
  query: {
    ...WORKER_GIT_FACT_QUERY_DEFINITIONS,
    ...CANOPY_QUERY_DEFINITIONS,
    ...CORE_TRANSPORT_QUERY_DEFINITIONS,
    // Admission only: the daemon explicitly installs these, never Electron.
    ...CORE_VAULT_QUERY_DEFINITIONS,
    // CAN-6997: only a daemon holding the Cloud account installs these.
    ...CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
    ...CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
    ...CORE_WORKTREE_RESIDUE_QUERY_DEFINITIONS,
    ...WORKER_TERMINAL_QUERY_DEFINITIONS,
    // Admission only: the ledger owner's internal reads (CAN-6986 L3).
    ...CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
    // The worktree terminal record the daemon's terminal module composes (CAN-7051).
    ...WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
    // Admission only: the daemon's preference document (CAN-8106); never Electron.
    ...CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
    // Admission only: the daemon's detected-plan list.
    'core.plan.detected.list':
      CORE_PLAN_QUERY_DEFINITIONS['core.plan.detected.list'],
    // Admission only: the daemon's tracked plan reads.
    'core.plan.list': CORE_PLAN_QUERY_DEFINITIONS['core.plan.list'],
    'core.plan.get': CORE_PLAN_QUERY_DEFINITIONS['core.plan.get'],
    // Admission only: the daemon's archived container list (CAN-4098).
    'core.archive.container.list':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
    // Admission only: the daemon's read-only catalog source list (CAN-9057).
    'core.catalog.source.list':
      CORE_CATALOG_SOURCE_QUERY_DEFINITIONS['core.catalog.source.list'],
    // Admission only: the daemon's memory snapshot list (CAN-9056).
    'core.memory.snapshot.list':
      CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS['core.memory.snapshot.list'],
  },
  instruction: {
    ...CANOPY_INSTRUCTION_DEFINITIONS,
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
    ...CORE_W5_RECOVERY_INSTRUCTIONS,
    ...CORE_VAULT_INSTRUCTION_DEFINITIONS,
    // CAN-6997: the daemon's account authority; never composed by Electron.
    ...CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS,
    ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
    // Admission only: the desktop owner's split-lock fences (CAN-4730 E2-G);
    // the daemon installs this, never Electron, and no interface profile.
    ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
    // Admission only: the ledger owner's internal writes (CAN-6986 L3); the
    // daemon installs these, never Electron, and no interface profile.
    ...CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
    // Window admission (CAN-8039); the daemon installs these, never Electron.
    ...CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
    // The W5 metadata commands the qualification daemon composes (W7a-3);
    // their own registries, not re-listed.
    'core.workspace.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.update'],
    ...CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
    // The worktree hook pause the daemon's W5 host composes (CAN-8885).
    'core.worktree.hooks.setPaused':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.worktree.hooks.setPaused'
      ],
    // The hook settings save the daemon's W5 host composes (CAN-4413).
    'core.workspace.hooks.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.hooks.update'
      ],
    // The terminal operations the daemon's terminal module composes
    // (CAN-5088); the web core serves the first set too (CAN-4160).
    ...WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's preference document (CAN-8106); never Electron.
    ...CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  },
  stream: {
    ...CANOPY_STREAM_DEFINITIONS,
    ...CORE_TRANSPORT_STREAM_DEFINITIONS,
    ...WORKER_TERMINAL_STREAM_DEFINITIONS,
    // The terminal events stream the daemon's terminal module composes (CAN-8038).
    ...WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
    // The script output stream the daemon's script module composes (CAN-5087).
    ...WORKER_SCRIPT_STREAM_DEFINITIONS,
    // The generation queue stream the daemon's code-graph module composes (CAN-5628).
    ...WORKER_CODE_GRAPH_STREAM_DEFINITIONS,
    // Admission only: the ledger's events for its owner (CAN-6986 L3).
    ...CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
    // Admission only: the daemon's write activity for its owner (CAN-4730
    // E2 2b); the daemon installs this, never Electron, and no interface.
    ...CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  },
};

interface DomainPolicy {
  readonly installed: readonly string[];
  readonly principals: readonly string[];
  readonly modes: Readonly<Record<string, readonly string[]>>;
}
// Annotations, not casts: the compiler checks the generated shape.
const DOMAINS: Readonly<
  Record<CanopyRuntimeProfile, Readonly<Record<string, DomainPolicy>>>
> = RUNTIME_PROFILE_DOMAINS;
const ACCESS_MODES: Readonly<Record<string, readonly string[]>> =
  RUNTIME_PROFILE_ACCESS_MODES;
const AUTHORITY_ONLY: readonly string[] = RUNTIME_PROFILE_AUTHORITY_ONLY;

export interface EffectiveRuntimeOperationsInput {
  profile: CanopyRuntimeProfile;
  /** The definitions the composition registered, never the whole catalog. */
  definitions: {
    queries: CanopyQueryDefinitionMap;
    instructions: CanopyInstructionDefinitionMap;
    streams: CanopyStreamDefinitionMap;
  };
  /** Resolved by the trusted host, never from caller identity fields; `null` fails closed. */
  principal: RuntimePrincipal | null;
  grants: readonly string[];
  /** Also list reachable operations the grants do not cover. */
  includeUnavailable?: boolean;
}

// Concrete shape: the manifest schema's catchall would widen fields to JSON.
interface Operation {
  name: string;
  kind: RuntimeOperationKind;
  version: number;
  placement: CanopyOperationPlacement;
  requiredGrants: string[];
}
interface OperationDefinition {
  readonly version: number;
  readonly placement: CanopyOperationPlacement;
  readonly requiredGrants: readonly string[];
}

/** Matches one operation against '*', 'reads', names, and '!name' tokens. */
function listed(
  tokens: readonly string[],
  name: string,
  kind: RuntimeOperationKind,
): boolean {
  return (
    !tokens.includes(`!${name}`) &&
    tokens.some(
      (token) =>
        token === '*' ||
        token === name ||
        (token === 'reads' && kind !== 'instruction'),
    )
  );
}

function policyFor(
  profile: CanopyRuntimeProfile,
  name: string,
): DomainPolicy | undefined {
  const rows = DOMAINS[profile];
  const domain = name.split('.').slice(0, 2).join('.');
  return Object.keys(rows).includes(domain) ? rows[domain] : undefined;
}

/** Whether `profile` installs the operation; absent domains install nothing. */
export function runtimeProfileInstalls(
  profile: CanopyRuntimeProfile,
  name: string,
  kind: RuntimeOperationKind,
): boolean {
  const policy = policyFor(profile, name);
  return (
    Object.prototype.hasOwnProperty.call(CATALOG[kind], name) &&
    policy !== undefined &&
    listed(policy.installed, name, kind)
  );
}

function operationsOf(
  definitions: EffectiveRuntimeOperationsInput['definitions'],
): Operation[] {
  const groups: readonly (readonly [
    RuntimeOperationKind,
    Readonly<Record<string, OperationDefinition>>,
  ])[] = [
    ['query', definitions.queries],
    ['instruction', definitions.instructions],
    ['stream', definitions.streams],
  ];
  return groups.flatMap(([kind, map]) =>
    Object.keys(map).map((name) => {
      const { version, placement, requiredGrants } = map[name];
      return {
        name,
        kind,
        version,
        placement,
        requiredGrants: [...requiredGrants],
      };
    }),
  );
}

/**
 * The installed operations `principal` may reach under runtime-profiles.yaml:
 * the domain row admits the principal and an access mode open to it lists the
 * operation. Core and authorityOnly operations stay with the host owner, so
 * only the authority mode reaches them. Domains without a row (fixtures,
 * unclassified modules) advertise nothing; use `runtimeProfileInstalls` to
 * reject them at composition.
 */
export function effectiveRuntimeOperations(
  input: EffectiveRuntimeOperationsInput,
): CoreRuntimeManifestOperation[] {
  const { profile, principal, grants } = input;
  if (principal === null || !RUNTIME_PRINCIPALS.includes(principal)) return [];
  const restricted = (name: string): boolean =>
    name.startsWith('core.') || AUTHORITY_ONLY.includes(name);
  const manifest: CoreRuntimeManifestOperation[] = [];
  for (const operation of operationsOf(input.definitions)) {
    const { name, kind } = operation;
    const policy = policyFor(profile, name);
    if (
      !policy?.principals.includes(principal) ||
      !runtimeProfileInstalls(profile, name, kind)
    )
      continue;
    const reachable = Object.keys(ACCESS_MODES).some(
      (mode) =>
        ACCESS_MODES[mode].includes(principal) &&
        (mode === 'authority' || mode === 'owner' || !restricted(name)) &&
        listed(policy.modes[mode] ?? [], name, kind),
    );
    const available = operation.requiredGrants.every((grant) =>
      grants.includes(grant),
    );
    if (reachable && (available || input.includeUnavailable))
      manifest.push({ ...operation, available });
  }
  return manifest.sort((a, b) => a.name.localeCompare(b.name));
}
