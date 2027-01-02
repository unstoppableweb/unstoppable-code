import {
  isTryItCapabilityArray,
  normalizeTryItCapabilities,
  type TryItCapability,
} from '../try-it';
import {
  CAPABILITY_FILE_SHA256_PATTERN,
  isPortableCapabilityPathSegment,
  isSafeCapabilityRelativePath,
} from '../capability-files';
import type { SelectionRefOwner } from '../plugins/selection-ref-owner';

export const CAPABILITY_BUNDLE_API_VERSION = 1;

export const CAPABILITY_BUNDLE_SKILL_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

export const CAPABILITY_BUNDLE_RESERVED_SKILL_NAME =
  '.capability-bundle-digest';

const FALLBACK_CAPABILITY_SKILL_NAME = 'skill';

export interface CapabilitySkillNameDraft {
  preferredName: string;
}

export function sanitizeCapabilitySkillName(name: string): string {
  const flattened = name.replace(/[^A-Za-z0-9._-]/g, '-');
  if (
    flattened.length === 0 ||
    flattened === '.' ||
    flattened === '..' ||
    flattened.toLowerCase() === CAPABILITY_BUNDLE_RESERVED_SKILL_NAME ||
    !CAPABILITY_BUNDLE_SKILL_NAME_PATTERN.test(flattened)
  ) {
    return FALLBACK_CAPABILITY_SKILL_NAME;
  }
  return flattened;
}

export interface CapabilitySkillNameAllocator {
  claim(preferredName: string): string;
  preview(preferredName: string): string;
}

export function createCapabilitySkillNameAllocator(): CapabilitySkillNameAllocator {
  const used = new Set<string>();
  const resolve = (preferredName: string): string => {
    const base = sanitizeCapabilitySkillName(preferredName);
    let name = base;
    for (let suffix = 2; used.has(name); suffix += 1) {
      name = `${base}-${String(suffix)}`;
    }
    return name;
  };
  return {
    claim(preferredName: string): string {
      const name = resolve(preferredName);
      used.add(name);
      return name;
    },
    preview: resolve,
  };
}

export function resolveCapabilitySkillNames(
  drafts: readonly CapabilitySkillNameDraft[],
): string[] {
  const allocator = createCapabilitySkillNameAllocator();
  return drafts.map((draft) => allocator.claim(draft.preferredName));
}

export const CAPABILITY_BUNDLE_RESERVED_MCP_SERVER_NAME = 'harness-tools';

export const CAPABILITY_BUNDLE_SKILL_ENTRYPOINT_FILENAME = 'SKILL.md';

export const CAPABILITY_BUNDLE_SHA256_PATTERN = CAPABILITY_FILE_SHA256_PATTERN;

export const CAPABILITY_BUNDLE_MAX_FILE_TREE_ENTRIES = 1024;

export const CAPABILITY_BUNDLE_MAX_MCP_SERVERS = 16;

export interface CapabilityBundleSkillFile {
  path: string;
  content: string;
}

export interface CapabilityBundleSkill {
  name: string;
  description: string;
  content: string;
  files?: CapabilityBundleSkillFile[];
}

export interface CapabilityBundleMcpServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
  displayName?: string;
  enabledTools?: string[];
}

export interface CapabilityBundleFileTreeEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface CapabilityBundleFileTree {
  root: string;
  entries: CapabilityBundleFileTreeEntry[];
}

export const CAPABILITY_BUNDLE_MEMORY_TREE_ROOT = '.canopy/memory';

export interface CapabilityBundleMemory {
  schemaVersion: 1;
  renderedAt: string;
  renderedBlock: string;
  scopes: {
    scopeId: string;
    kind: 'user' | 'project';
    projectId: string | null;
    revision: number;
    cursor: string;
  }[];
  files: CapabilityBundleFileTreeEntry[];
}

export interface CapabilityBundleSkillRef {
  sourceId: string;
  skillName: string;
  owner?: SelectionRefOwner;
}

export interface CapabilityBundlePluginRef {
  marketplaceId: string;
  pluginName: string;
  owner?: SelectionRefOwner;
}

export interface CapabilityBundleMcpServerRef {
  serverId: string;
  configId: string;
}

export interface CapabilityBundleResolvedEntry {
  kind: 'skill' | 'plugin' | 'mcp';
  ref: string;
  contentHash?: string;
}

export interface CapabilityBundleSkippedMcpServer {
  serverId: string;
  configId: string;
  via:
    | { kind: 'direct' }
    | { kind: 'plugin'; marketplaceId: string; pluginName: string };
  reason: 'not_connected' | 'needs_reconnect';
}

export const CAPABILITY_UNAVAILABLE_REASONS = [
  'deleted',
  'no_access',
  'removed_from_catalog',
  'catalog_disabled',
  'marketplace_sync_failed',
  'awaiting_rematerialization',
  'not_connected',
  'needs_reconnect',
  'turned_off',
  'connections_unavailable',
  'desktop_only',
  'invalid_skill',
  'invalid_ref',
  'limit_exceeded',
  'files_unavailable',
  'partial',
] as const;

export type CapabilityUnavailableReason =
  (typeof CAPABILITY_UNAVAILABLE_REASONS)[number];

export const CAPABILITY_UNAVAILABLE_DISPOSITIONS = [
  'gone',
  'unavailable',
  'unsupported',
  'degraded',
] as const;

export type CapabilityUnavailableDisposition =
  (typeof CAPABILITY_UNAVAILABLE_DISPOSITIONS)[number];

export type CapabilityUnavailableVia =
  | { kind: 'direct' }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string };

export type CapabilityUnavailableRef =
  | {
      kind: 'skill';
      sourceId: string;
      skillName: string;
      owner?: SelectionRefOwner;
      via: CapabilityUnavailableVia;
    }
  | {
      kind: 'plugin';
      marketplaceId: string;
      pluginName: string;
      owner?: SelectionRefOwner;
      via: CapabilityUnavailableVia;
    }
  | {
      kind: 'mcpServer';
      serverId: string;
      configId: string;
      via: CapabilityUnavailableVia;
    };

export interface CapabilityUnavailable {
  ref: CapabilityUnavailableRef;
  displayName?: string;
  reason: string;
  disposition: string;
  recheck?: string;
}

export const CAPABILITY_UNAVAILABLE_RECHECK_MAX_LENGTH = 200;

export const CAPABILITY_UNAVAILABLE_DISPLAY_NAME_MAX_LENGTH = 120;

export const CAPABILITY_BUNDLE_CATALOG_BRAND_MAX_LENGTH = 64;

export interface CapabilityBundleProvenance {
  unresolvedCapabilities?: TryItCapability[];
  collectionIds: string[];
  skillRefs: CapabilityBundleSkillRef[];
  pluginRefs: CapabilityBundlePluginRef[];
  mcpServerRefs: CapabilityBundleMcpServerRef[];
  resolved: CapabilityBundleResolvedEntry[];
  skippedMcpServers?: CapabilityBundleSkippedMcpServer[];
  unavailable?: CapabilityUnavailable[];
  catalogBrand?: string;
}

export interface CapabilityBundleV1 {
  version: 1;
  instructions: string[];
  skills: CapabilityBundleSkill[];
  mcpServers: CapabilityBundleMcpServer[];
  fileTrees?: CapabilityBundleFileTree[];
  memory?: CapabilityBundleMemory;
  provenance: CapabilityBundleProvenance;
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) && Object.values(value).every((v) => typeof v === 'string')
  );
}

export function isCapabilityBundleSkillFile(
  value: unknown,
): value is CapabilityBundleSkillFile {
  return (
    isRecord(value) &&
    isNonEmptyString(value.path) &&
    typeof value.content === 'string'
  );
}

export function isCapabilityBundleSkill(
  value: unknown,
): value is CapabilityBundleSkill {
  return (
    isRecord(value) &&
    isNonEmptyString(value.name) &&
    typeof value.description === 'string' &&
    typeof value.content === 'string' &&
    (value.files === undefined ||
      (Array.isArray(value.files) &&
        value.files.every(isCapabilityBundleSkillFile)))
  );
}

export function isCapabilityBundleMcpServer(
  value: unknown,
): value is CapabilityBundleMcpServer {
  return (
    isRecord(value) &&
    isNonEmptyString(value.name) &&
    isNonEmptyString(value.url) &&
    (value.headers === undefined || isStringRecord(value.headers)) &&
    (value.displayName === undefined ||
      typeof value.displayName === 'string') &&
    (value.enabledTools === undefined ||
      (Array.isArray(value.enabledTools) &&
        value.enabledTools.every(isNonEmptyString)))
  );
}

export function isCapabilityBundleFileTreeEntry(
  value: unknown,
): value is CapabilityBundleFileTreeEntry {
  return (
    isRecord(value) &&
    isNonEmptyString(value.path) &&
    typeof value.sha256 === 'string' &&
    CAPABILITY_BUNDLE_SHA256_PATTERN.test(value.sha256) &&
    typeof value.size === 'number' &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0
  );
}

function isCapabilityBundleMemoryScope(
  value: unknown,
): value is CapabilityBundleMemory['scopes'][number] {
  return (
    isRecord(value) &&
    isNonEmptyString(value.scopeId) &&
    (value.kind === 'user' || value.kind === 'project') &&
    (value.projectId === null || isNonEmptyString(value.projectId)) &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    isNonEmptyString(value.cursor)
  );
}

function isCapabilityBundleMemory(
  value: unknown,
): value is CapabilityBundleMemory {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    isNonEmptyString(value.renderedAt) &&
    typeof value.renderedBlock === 'string' &&
    Array.isArray(value.scopes) &&
    value.scopes.every(isCapabilityBundleMemoryScope) &&
    Array.isArray(value.files) &&
    value.files.every(isCapabilityBundleFileTreeEntry)
  );
}

export function isCapabilityBundleFileTree(
  value: unknown,
): value is CapabilityBundleFileTree {
  return (
    isRecord(value) &&
    isNonEmptyString(value.root) &&
    Array.isArray(value.entries) &&
    value.entries.every(isCapabilityBundleFileTreeEntry)
  );
}

function isOptionalSelectionRefOwner(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      value.type === 'organization' &&
      isNonEmptyString(value.organizationId))
  );
}

function isCapabilityBundleSkillRef(
  value: unknown,
): value is CapabilityBundleSkillRef {
  return (
    isRecord(value) &&
    isNonEmptyString(value.sourceId) &&
    isNonEmptyString(value.skillName) &&
    isOptionalSelectionRefOwner(value.owner)
  );
}

function isCapabilityBundlePluginRef(
  value: unknown,
): value is CapabilityBundlePluginRef {
  return (
    isRecord(value) &&
    isNonEmptyString(value.marketplaceId) &&
    isNonEmptyString(value.pluginName) &&
    isOptionalSelectionRefOwner(value.owner)
  );
}

function isCapabilityBundleMcpServerRef(
  value: unknown,
): value is CapabilityBundleMcpServerRef {
  return (
    isRecord(value) &&
    isNonEmptyString(value.serverId) &&
    isNonEmptyString(value.configId)
  );
}

export function isCapabilityBundleResolvedEntry(
  value: unknown,
): value is CapabilityBundleResolvedEntry {
  return (
    isRecord(value) &&
    (value.kind === 'skill' ||
      value.kind === 'plugin' ||
      value.kind === 'mcp') &&
    isNonEmptyString(value.ref) &&
    (value.contentHash === undefined || typeof value.contentHash === 'string')
  );
}

export function isCapabilityBundleSkippedMcpServer(
  value: unknown,
): value is CapabilityBundleSkippedMcpServer {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.serverId) ||
    !isNonEmptyString(value.configId) ||
    (value.reason !== 'not_connected' && value.reason !== 'needs_reconnect') ||
    !isRecord(value.via)
  )
    return false;
  const via = value.via;
  return (
    via.kind === 'direct' ||
    (via.kind === 'plugin' &&
      isNonEmptyString(via.marketplaceId) &&
      isNonEmptyString(via.pluginName))
  );
}

function isCapabilityUnavailableVia(
  value: unknown,
): value is CapabilityUnavailableVia {
  return (
    isRecord(value) &&
    (value.kind === 'direct' ||
      (value.kind === 'plugin' &&
        isNonEmptyString(value.marketplaceId) &&
        isNonEmptyString(value.pluginName)))
  );
}

export function isCapabilityUnavailableRef(
  value: unknown,
): value is CapabilityUnavailableRef {
  if (!isRecord(value) || !isCapabilityUnavailableVia(value.via)) return false;
  switch (value.kind) {
    case 'skill':
      return (
        isNonEmptyString(value.sourceId) &&
        isNonEmptyString(value.skillName) &&
        isOptionalSelectionRefOwner(value.owner)
      );
    case 'plugin':
      return (
        isNonEmptyString(value.marketplaceId) &&
        isNonEmptyString(value.pluginName) &&
        isOptionalSelectionRefOwner(value.owner)
      );
    case 'mcpServer':
      return (
        isNonEmptyString(value.serverId) && isNonEmptyString(value.configId)
      );
    default:
      return false;
  }
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((candidate) => candidate === value);
}

export function isCapabilityUnavailable(
  value: unknown,
): value is CapabilityUnavailable {
  return (
    isRecord(value) &&
    isCapabilityUnavailableRef(value.ref) &&
    (value.displayName === undefined ||
      typeof value.displayName === 'string') &&
    isNonEmptyString(value.reason) &&
    isNonEmptyString(value.disposition) &&
    (value.recheck === undefined || typeof value.recheck === 'string')
  );
}

export function isKnownCapabilityUnavailableReason(
  reason: string,
): reason is CapabilityUnavailableReason {
  return isOneOf(CAPABILITY_UNAVAILABLE_REASONS, reason);
}

export function capabilityUnavailableDisposition(
  record: Pick<CapabilityUnavailable, 'reason' | 'disposition'>,
): CapabilityUnavailableDisposition {
  return isKnownCapabilityUnavailableReason(record.reason) &&
    isOneOf(CAPABILITY_UNAVAILABLE_DISPOSITIONS, record.disposition)
    ? record.disposition
    : 'degraded';
}

export function isLegacyCapabilityBundleProvenance(bundle: {
  readonly warnings: readonly string[];
  readonly provenance: Pick<CapabilityBundleProvenance, 'unavailable'>;
}): boolean {
  return (
    bundle.warnings.length > 0 && bundle.provenance.unavailable === undefined
  );
}

export function isCapabilityBundleProvenance(
  value: unknown,
): value is CapabilityBundleProvenance {
  return (
    isRecord(value) &&
    isStringArray(value.collectionIds) &&
    (value.unresolvedCapabilities === undefined ||
      isTryItCapabilityArray(value.unresolvedCapabilities)) &&
    Array.isArray(value.skillRefs) &&
    value.skillRefs.every(isCapabilityBundleSkillRef) &&
    Array.isArray(value.pluginRefs) &&
    value.pluginRefs.every(isCapabilityBundlePluginRef) &&
    Array.isArray(value.mcpServerRefs) &&
    value.mcpServerRefs.every(isCapabilityBundleMcpServerRef) &&
    Array.isArray(value.resolved) &&
    value.resolved.every(isCapabilityBundleResolvedEntry) &&
    (value.skippedMcpServers === undefined ||
      (Array.isArray(value.skippedMcpServers) &&
        value.skippedMcpServers.every(isCapabilityBundleSkippedMcpServer))) &&
    (value.unavailable === undefined ||
      (Array.isArray(value.unavailable) &&
        value.unavailable.every(isCapabilityUnavailable))) &&
    (value.catalogBrand === undefined || typeof value.catalogBrand === 'string')
  );
}

export function isCapabilityBundleV1(
  value: unknown,
): value is CapabilityBundleV1 {
  return (
    isRecord(value) &&
    value.version === 1 &&
    isStringArray(value.instructions) &&
    Array.isArray(value.skills) &&
    value.skills.every(isCapabilityBundleSkill) &&
    Array.isArray(value.mcpServers) &&
    value.mcpServers.every(isCapabilityBundleMcpServer) &&
    (value.fileTrees === undefined ||
      (Array.isArray(value.fileTrees) &&
        value.fileTrees.every(isCapabilityBundleFileTree))) &&
    (value.memory === undefined || isCapabilityBundleMemory(value.memory)) &&
    isCapabilityBundleProvenance(value.provenance) &&
    isStringArray(value.warnings)
  );
}

export function isPortableCapabilityBundlePathSegment(
  segment: string,
): boolean {
  return isPortableCapabilityPathSegment(segment);
}

const SAFE_RELATIVE_PATH_REQUIREMENT =
  'must be a relative POSIX path with no empty, "." or ".." segment, no ' +
  'leading "/", no "\\", no drive prefix, and no Windows-hostile segment ' +
  '(reserved device name, a <>:"|?* or control character, or trailing "." ' +
  'or space)';

function isSafeRelativePosixPath(path: string): boolean {
  return isSafeCapabilityRelativePath(path);
}

export interface DestinationConflict {
  kind: 'duplicate' | 'directory-prefix' | 'nested-under-file';
  existing: string;
}

export function createDestinationCollisionTracker(): {
  add(destination: string): DestinationConflict | null;
} {
  const fileDestinations = new Map<string, string>();
  const directoryDestinations = new Map<string, string>();
  return {
    add(destination: string): DestinationConflict | null {
      const folded = destination.toLowerCase();
      const duplicate = fileDestinations.get(folded);
      if (duplicate !== undefined) {
        return { kind: 'duplicate', existing: duplicate };
      }
      const nestedEntry = directoryDestinations.get(folded);
      if (nestedEntry !== undefined) {
        return { kind: 'directory-prefix', existing: nestedEntry };
      }
      const segments = folded.split('/');
      let prefix = '';
      for (let i = 0; i < segments.length - 1; i += 1) {
        prefix = i === 0 ? segments[0] : `${prefix}/${segments[i]}`;
        const ancestorFile = fileDestinations.get(prefix);
        if (ancestorFile !== undefined) {
          return { kind: 'nested-under-file', existing: ancestorFile };
        }
      }
      fileDestinations.set(folded, destination);
      prefix = '';
      for (let i = 0; i < segments.length - 1; i += 1) {
        prefix = i === 0 ? segments[0] : `${prefix}/${segments[i]}`;
        if (!directoryDestinations.has(prefix)) {
          directoryDestinations.set(prefix, destination);
        }
      }
      return null;
    },
  };
}

function isHttpUrlWithHost(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.host.length === 0) return false;
  return url.startsWith(parsed.origin);
}

const CREDENTIAL_HEADER_NAMES: readonly string[] = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
];

const API_KEY_HEADER_NAME_PATTERN = /(?:^|[-_])api[-_]?key$/;

const TOKEN_OR_SECRET_HEADER_NAME_PATTERN = /(?:^|[-_])(?:token|secret)$/;

const AUTH_COMPONENT_HEADER_NAME_PATTERN = /(?:^|[-_])auth(?:[-_]|$)/;

function isCredentialHeaderName(name: string): boolean {
  const lowered = name.toLowerCase();
  return (
    CREDENTIAL_HEADER_NAMES.includes(lowered) ||
    API_KEY_HEADER_NAME_PATTERN.test(lowered) ||
    TOKEN_OR_SECRET_HEADER_NAME_PATTERN.test(lowered) ||
    AUTH_COMPONENT_HEADER_NAME_PATTERN.test(lowered)
  );
}

export interface CapabilityBundleValidationPolicy {
  allowedMcpOrigins?: readonly string[];
}

function normalizeAllowedOrigins(origins: readonly string[]): Set<string> {
  const normalized = new Set<string>();
  for (const origin of origins) {
    try {
      normalized.add(new URL(origin).origin);
    } catch {}
  }
  return normalized;
}

export function validateCapabilityBundle(
  bundle: CapabilityBundleV1,
  policy: CapabilityBundleValidationPolicy = {},
): string[] {
  const errors: string[] = [];

  const seenSkillNames = new Set<string>();
  for (const skill of bundle.skills) {
    if (skill.name === '.' || skill.name === '..') {
      errors.push(`skill name "${skill.name}" is not a valid name`);
    } else if (
      skill.name.toLowerCase() === CAPABILITY_BUNDLE_RESERVED_SKILL_NAME
    ) {
      errors.push(
        `skill name "${skill.name}" is reserved by the runner digest sentinel`,
      );
    } else if (!CAPABILITY_BUNDLE_SKILL_NAME_PATTERN.test(skill.name)) {
      errors.push(
        `skill name "${skill.name}" must match ${String(
          CAPABILITY_BUNDLE_SKILL_NAME_PATTERN,
        )} (plugin-namespaced names must be pre-flattened; "/" is forbidden)`,
      );
    }
    if (seenSkillNames.has(skill.name)) {
      errors.push(`duplicate skill name "${skill.name}"`);
    }
    seenSkillNames.add(skill.name);

    const fileDestinations = createDestinationCollisionTracker();
    fileDestinations.add(CAPABILITY_BUNDLE_SKILL_ENTRYPOINT_FILENAME);
    for (const file of skill.files ?? []) {
      if (!isSafeRelativePosixPath(file.path)) {
        errors.push(
          `skill "${skill.name}" file path "${file.path}" ` +
            SAFE_RELATIVE_PATH_REQUIREMENT,
        );
        continue;
      }
      const conflict = fileDestinations.add(file.path);
      if (conflict === null) continue;
      if (conflict.existing === CAPABILITY_BUNDLE_SKILL_ENTRYPOINT_FILENAME) {
        errors.push(
          `skill "${skill.name}" file path "${file.path}" collides with the ` +
            `generated ${CAPABILITY_BUNDLE_SKILL_ENTRYPOINT_FILENAME} ` +
            'entrypoint',
        );
      } else if (conflict.kind === 'duplicate') {
        errors.push(
          `skill "${skill.name}" duplicate file path "${file.path}"` +
            (conflict.existing === file.path
              ? ''
              : ` (collides with "${conflict.existing}" on case-insensitive ` +
                'filesystems)'),
        );
      } else if (conflict.kind === 'directory-prefix') {
        errors.push(
          `skill "${skill.name}" file path "${file.path}" is a directory ` +
            `prefix of "${conflict.existing}"`,
        );
      } else {
        errors.push(
          `skill "${skill.name}" file path "${file.path}" is nested under ` +
            `file path "${conflict.existing}"`,
        );
      }
    }
  }

  const allowedOrigins =
    policy.allowedMcpOrigins === undefined
      ? undefined
      : normalizeAllowedOrigins(policy.allowedMcpOrigins);
  if (bundle.mcpServers.length > CAPABILITY_BUNDLE_MAX_MCP_SERVERS) {
    errors.push(
      `mcp servers exceed ${String(CAPABILITY_BUNDLE_MAX_MCP_SERVERS)} entries`,
    );
  }
  const seenServerNames = new Set<string>();
  for (const server of bundle.mcpServers) {
    if (server.name === CAPABILITY_BUNDLE_RESERVED_MCP_SERVER_NAME) {
      errors.push(
        `mcp server name "${CAPABILITY_BUNDLE_RESERVED_MCP_SERVER_NAME}" is ` +
          'reserved by the harness bridge',
      );
    }
    if (seenServerNames.has(server.name)) {
      errors.push(`duplicate mcp server name "${server.name}"`);
    }
    seenServerNames.add(server.name);
    if (server.displayName !== undefined && server.displayName.length > 120) {
      errors.push(
        `mcp server "${server.name}" displayName exceeds 120 characters`,
      );
    }
    const seenTools = new Set<string>();
    for (const tool of server.enabledTools ?? []) {
      if (tool.length === 0) {
        errors.push(
          `mcp server "${server.name}" enabledTools contains an empty string`,
        );
      }
      if (seenTools.has(tool)) {
        errors.push(
          `mcp server "${server.name}" duplicate enabledTools entry "${tool}"`,
        );
      }
      seenTools.add(tool);
    }

    if (!isHttpUrlWithHost(server.url)) {
      errors.push(
        `mcp server "${server.name}" url "${server.url}" must be an http(s) ` +
          'URL with a non-empty host',
      );
    } else if (
      allowedOrigins !== undefined &&
      !allowedOrigins.has(new URL(server.url).origin)
    ) {
      errors.push(
        `mcp server "${server.name}" url "${server.url}" origin is not an ` +
          'allowed MCP proxy origin',
      );
    }

    for (const headerName of Object.keys(server.headers ?? {})) {
      if (isCredentialHeaderName(headerName)) {
        errors.push(
          `mcp server "${server.name}" header "${headerName}" is a ` +
            'credential-bearing header; bundles are secret-free — provider ' +
            'auth belongs at the proxy, never in bundle data',
        );
      }
    }
  }

  const treeDestinations = createDestinationCollisionTracker();
  const fileTreeEntryCount = (bundle.fileTrees ?? [])
    .filter((tree) => tree.root !== CAPABILITY_BUNDLE_MEMORY_TREE_ROOT)
    .reduce((total, tree) => total + tree.entries.length, 0);
  if (fileTreeEntryCount > CAPABILITY_BUNDLE_MAX_FILE_TREE_ENTRIES) {
    errors.push(
      `file trees exceed ${String(CAPABILITY_BUNDLE_MAX_FILE_TREE_ENTRIES)} aggregate entries`,
    );
  }
  for (const tree of bundle.fileTrees ?? []) {
    const rootOk = isSafeRelativePosixPath(tree.root);
    if (!rootOk) {
      errors.push(
        `file tree root "${tree.root}" ${SAFE_RELATIVE_PATH_REQUIREMENT}`,
      );
    }
    for (const entry of tree.entries) {
      if (!isSafeRelativePosixPath(entry.path)) {
        errors.push(
          `file tree "${tree.root}" entry path "${entry.path}" ` +
            SAFE_RELATIVE_PATH_REQUIREMENT,
        );
        continue;
      }
      if (!rootOk) continue;

      const destination = `${tree.root}/${entry.path}`;
      const conflict = treeDestinations.add(destination);
      if (conflict === null) continue;
      if (conflict.kind === 'duplicate') {
        errors.push(
          `duplicate file tree destination "${destination}"` +
            (conflict.existing === destination
              ? ''
              : ` (collides with "${conflict.existing}" on case-insensitive ` +
                'filesystems)'),
        );
      } else if (conflict.kind === 'directory-prefix') {
        errors.push(
          `file tree destination "${destination}" is a directory prefix of ` +
            `"${conflict.existing}"`,
        );
      } else {
        errors.push(
          `file tree destination "${destination}" is nested under file ` +
            `destination "${conflict.existing}"`,
        );
      }
    }
  }

  errors.push(...validateCapabilityBundleMemory(bundle));
  errors.push(...validateCapabilityUnavailable(bundle));
  const catalogBrand = bundle.provenance.catalogBrand;
  if (catalogBrand !== undefined) {
    if (catalogBrand.length === 0)
      errors.push('provenance.catalogBrand is empty');
    else if (catalogBrand.length > CAPABILITY_BUNDLE_CATALOG_BRAND_MAX_LENGTH)
      errors.push(
        `provenance.catalogBrand is over ${String(CAPABILITY_BUNDLE_CATALOG_BRAND_MAX_LENGTH)} characters`,
      );
  }

  return errors;
}

function memoryEntryKey(entry: CapabilityBundleFileTreeEntry): string {
  return `${entry.path}\0${entry.sha256}\0${String(entry.size)}`;
}

function validateCapabilityBundleMemory(bundle: CapabilityBundleV1): string[] {
  const trees = (bundle.fileTrees ?? []).filter(
    (tree) => tree.root === CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
  );
  const memory = bundle.memory;
  if (memory === undefined) {
    return trees.length === 0
      ? []
      : [`file tree "${CAPABILITY_BUNDLE_MEMORY_TREE_ROOT}" has no memory`];
  }
  const errors: string[] = [];
  if (trees.length > 1) {
    errors.push(`more than one "${CAPABILITY_BUNDLE_MEMORY_TREE_ROOT}" tree`);
  }
  const tree = trees.length === 0 ? undefined : trees[0];
  if (memory.files.length === 0) {
    if (tree !== undefined) errors.push('memory has a file tree but no files');
    return errors;
  }
  if (tree === undefined) {
    errors.push('memory files have no file tree');
    return errors;
  }
  const expected = new Set(memory.files.map(memoryEntryKey));
  const actual = new Set(tree.entries.map(memoryEntryKey));
  if (
    expected.size !== memory.files.length ||
    actual.size !== tree.entries.length ||
    expected.size !== actual.size ||
    [...expected].some((key) => !actual.has(key))
  ) {
    errors.push('memory files and their file tree differ');
  }
  return errors;
}

function describeCapabilityUnavailableRef(
  ref: CapabilityUnavailableRef,
): string {
  switch (ref.kind) {
    case 'skill':
      return `skill "${ref.sourceId}/${ref.skillName}"`;
    case 'plugin':
      return `plugin "${ref.marketplaceId}/${ref.pluginName}"`;
    case 'mcpServer':
      return `mcpServer "${ref.serverId}/${ref.configId}"`;
  }
}

function sameOwner(
  a: SelectionRefOwner | undefined,
  b: SelectionRefOwner | undefined,
): boolean {
  return a?.organizationId === b?.organizationId;
}

function selectsCapabilityUnavailableRef(
  provenance: CapabilityBundleProvenance,
  ref: CapabilityUnavailableRef,
): boolean {
  switch (ref.kind) {
    case 'skill':
      return provenance.skillRefs.some(
        (entry) =>
          entry.sourceId === ref.sourceId &&
          entry.skillName === ref.skillName &&
          sameOwner(entry.owner, ref.owner),
      );
    case 'plugin':
      return provenance.pluginRefs.some(
        (entry) =>
          entry.marketplaceId === ref.marketplaceId &&
          entry.pluginName === ref.pluginName &&
          sameOwner(entry.owner, ref.owner),
      );
    case 'mcpServer':
      return provenance.mcpServerRefs.some(
        (entry) =>
          entry.serverId === ref.serverId && entry.configId === ref.configId,
      );
  }
}

function validateCapabilityUnavailable(bundle: CapabilityBundleV1): string[] {
  const records = bundle.provenance.unavailable;
  if (records === undefined) return [];
  const errors: string[] = [];
  if (bundle.warnings.length === 0) {
    errors.push(
      'provenance.unavailable is present but the bundle has no warnings',
    );
  }
  const seen = new Set<string>();
  for (const record of records) {
    const label = describeCapabilityUnavailableRef(record.ref);
    const identity = JSON.stringify(
      serializeCanonicalCapabilityUnavailableRef(record.ref),
    );
    if (seen.has(identity)) {
      errors.push(`provenance.unavailable has a duplicate record for ${label}`);
    }
    seen.add(identity);
    if (
      record.displayName !== undefined &&
      record.displayName.length > CAPABILITY_UNAVAILABLE_DISPLAY_NAME_MAX_LENGTH
    ) {
      errors.push(
        `provenance.unavailable record for ${label} has a displayName over ${String(CAPABILITY_UNAVAILABLE_DISPLAY_NAME_MAX_LENGTH)} characters`,
      );
    }
    if (
      record.recheck !== undefined &&
      record.recheck.length > CAPABILITY_UNAVAILABLE_RECHECK_MAX_LENGTH
    ) {
      errors.push(
        `provenance.unavailable record for ${label} has a recheck marker over ${String(CAPABILITY_UNAVAILABLE_RECHECK_MAX_LENGTH)} characters`,
      );
    }
    if (!isKnownCapabilityUnavailableReason(record.reason)) {
      errors.push(
        `provenance.unavailable record for ${label} has an unknown reason "${record.reason}"`,
      );
    }
    if (!isOneOf(CAPABILITY_UNAVAILABLE_DISPOSITIONS, record.disposition)) {
      errors.push(
        `provenance.unavailable record for ${label} has an unknown disposition "${record.disposition}"`,
      );
    }
    const via = record.ref.via;
    if (via.kind === 'plugin') {
      if (
        !bundle.provenance.pluginRefs.some(
          (entry) =>
            entry.marketplaceId === via.marketplaceId &&
            entry.pluginName === via.pluginName,
        )
      ) {
        errors.push(
          `provenance.unavailable record for ${label} names a plugin the selection does not`,
        );
      }
    } else if (
      !selectsCapabilityUnavailableRef(bundle.provenance, record.ref)
    ) {
      errors.push(
        `provenance.unavailable record for ${label} names a ref the selection does not`,
      );
    }
  }
  return errors;
}

export function serializeCanonicalCapabilityBundle(
  bundle: CapabilityBundleV1,
): string {
  const canonical = {
    version: bundle.version,
    instructions: bundle.instructions,
    skills: bundle.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      content: skill.content,
      ...(skill.files === undefined
        ? {}
        : {
            files: skill.files.map((file) => ({
              path: file.path,
              content: file.content,
            })),
          }),
    })),
    mcpServers: bundle.mcpServers.map((server) => ({
      name: server.name,
      url: server.url,
      ...(server.headers === undefined
        ? {}
        : { headers: sortRecordKeys(server.headers) }),
      ...(server.displayName === undefined
        ? {}
        : { displayName: server.displayName }),
      ...(server.enabledTools === undefined
        ? {}
        : { enabledTools: Array.from(new Set(server.enabledTools)).sort() }),
    })),
    ...(bundle.fileTrees === undefined
      ? {}
      : {
          fileTrees: bundle.fileTrees.map((tree) => ({
            root: tree.root,
            entries: tree.entries.map((entry) => ({
              path: entry.path,
              sha256: entry.sha256,
              size: entry.size,
            })),
          })),
        }),
    ...(bundle.memory === undefined
      ? {}
      : {
          memory: {
            schemaVersion: bundle.memory.schemaVersion,
            renderedAt: bundle.memory.renderedAt,
            renderedBlock: bundle.memory.renderedBlock,
            scopes: bundle.memory.scopes.map((scope) => ({
              scopeId: scope.scopeId,
              kind: scope.kind,
              projectId: scope.projectId,
              revision: scope.revision,
              cursor: scope.cursor,
            })),
            files: bundle.memory.files.map((file) => ({
              path: file.path,
              sha256: file.sha256,
              size: file.size,
            })),
          },
        }),
    provenance: {
      collectionIds: bundle.provenance.collectionIds,
      ...(bundle.provenance.unresolvedCapabilities?.length
        ? {
            unresolvedCapabilities: normalizeTryItCapabilities(
              bundle.provenance.unresolvedCapabilities,
            ),
          }
        : {}),
      skillRefs: bundle.provenance.skillRefs.map((ref) => ({
        sourceId: ref.sourceId,
        skillName: ref.skillName,
        ...canonicalOwner(ref.owner),
      })),
      pluginRefs: bundle.provenance.pluginRefs.map((ref) => ({
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
        ...canonicalOwner(ref.owner),
      })),
      mcpServerRefs: bundle.provenance.mcpServerRefs.map((ref) => ({
        serverId: ref.serverId,
        configId: ref.configId,
      })),
      resolved: [...bundle.provenance.resolved]
        .sort(
          (a, b) =>
            compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.ref, b.ref),
        )
        .map((entry) => ({
          kind: entry.kind,
          ref: entry.ref,
          ...(entry.contentHash === undefined
            ? {}
            : { contentHash: entry.contentHash }),
        })),
      ...(bundle.provenance.skippedMcpServers === undefined
        ? {}
        : {
            skippedMcpServers: bundle.provenance.skippedMcpServers.map(
              (entry) => ({
                serverId: entry.serverId,
                configId: entry.configId,
                via:
                  entry.via.kind === 'plugin'
                    ? {
                        kind: entry.via.kind,
                        marketplaceId: entry.via.marketplaceId,
                        pluginName: entry.via.pluginName,
                      }
                    : { kind: entry.via.kind },
                reason: entry.reason,
              }),
            ),
          }),
      ...(bundle.provenance.unavailable === undefined
        ? {}
        : {
            unavailable: bundle.provenance.unavailable.map((record) => ({
              ref: serializeCanonicalCapabilityUnavailableRef(record.ref),
              ...(record.displayName === undefined
                ? {}
                : { displayName: record.displayName }),
              reason: record.reason,
              disposition: record.disposition,
              ...(record.recheck === undefined
                ? {}
                : { recheck: record.recheck }),
            })),
          }),
      ...(bundle.provenance.catalogBrand === undefined
        ? {}
        : { catalogBrand: bundle.provenance.catalogBrand }),
    },
    warnings: bundle.warnings,
  };
  return JSON.stringify(canonical);
}

function canonicalOwner(owner: SelectionRefOwner | undefined): {
  owner?: SelectionRefOwner;
} {
  return owner === undefined
    ? {}
    : {
        owner: { type: owner.type, organizationId: owner.organizationId },
      };
}

function serializeCanonicalCapabilityUnavailableVia(
  via: CapabilityUnavailableVia,
): CapabilityUnavailableVia {
  return via.kind === 'plugin'
    ? {
        kind: via.kind,
        marketplaceId: via.marketplaceId,
        pluginName: via.pluginName,
      }
    : { kind: via.kind };
}

function serializeCanonicalCapabilityUnavailableRef(
  ref: CapabilityUnavailableRef,
): CapabilityUnavailableRef {
  const via = serializeCanonicalCapabilityUnavailableVia(ref.via);
  switch (ref.kind) {
    case 'skill':
      return {
        kind: ref.kind,
        sourceId: ref.sourceId,
        skillName: ref.skillName,
        ...canonicalOwner(ref.owner),
        via,
      };
    case 'plugin':
      return {
        kind: ref.kind,
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
        ...canonicalOwner(ref.owner),
        via,
      };
    case 'mcpServer':
      return {
        kind: ref.kind,
        serverId: ref.serverId,
        configId: ref.configId,
        via,
      };
  }
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function recordFromEntries<T>(
  entries: readonly (readonly [string, T])[],
): Record<string, T> {
  return Object.fromEntries(entries);
}

function sortRecordKeys(
  record: Record<string, string>,
): Record<string, string> {
  const entries: [string, string][] = Object.keys(record)
    .sort()
    .map((key) => [key, record[key]]);
  return recordFromEntries(entries);
}

export const CAPABILITY_BUNDLE_DIGEST_PREFIX = 'cb:v1:';

const CAPABILITY_BUNDLE_DIGEST_BODY_PATTERN = /^[A-Za-z0-9_-]+$/;

export function formatCapabilityBundleDigest(sha256Base64Url: string): string {
  return `${CAPABILITY_BUNDLE_DIGEST_PREFIX}${sha256Base64Url}`;
}

export function isCapabilityBundleDigest(value: string): boolean {
  if (!value.startsWith(CAPABILITY_BUNDLE_DIGEST_PREFIX)) return false;
  const body = value.slice(CAPABILITY_BUNDLE_DIGEST_PREFIX.length);
  return CAPABILITY_BUNDLE_DIGEST_BODY_PATTERN.test(body);
}

export function projectMcpServersForClaudeCode(
  bundle: CapabilityBundleV1,
): Record<
  string,
  { type: 'http'; url: string; headers?: Record<string, string> }
> {
  const entries: [
    string,
    { type: 'http'; url: string; headers?: Record<string, string> },
  ][] = bundle.mcpServers.map((server) => [
    server.name,
    {
      type: 'http',
      url: server.url,
      ...(server.headers === undefined ? {} : { headers: server.headers }),
    },
  ]);
  return recordFromEntries(entries);
}

export interface CapabilityBundleRef {
  version: number;
  digest: string;
}

export interface CapabilityBundleSessionState {
  activeBundle?: CapabilityBundleRef;
  pendingBundle?: CapabilityBundleRef;
}

export interface CapabilityBundleAppliedEvent {
  sessionId: string;
  digest: string;
  previousDigest?: string;
  appliedAtTurn: number;
}

export function isCapabilityBundleRef(
  value: unknown,
): value is CapabilityBundleRef {
  return (
    isRecord(value) &&
    typeof value.version === 'number' &&
    Number.isSafeInteger(value.version) &&
    value.version >= 1 &&
    typeof value.digest === 'string' &&
    isCapabilityBundleDigest(value.digest)
  );
}

export function isCapabilityBundleSessionState(
  value: unknown,
): value is CapabilityBundleSessionState {
  return (
    isRecord(value) &&
    (value.activeBundle === undefined ||
      isCapabilityBundleRef(value.activeBundle)) &&
    (value.pendingBundle === undefined ||
      isCapabilityBundleRef(value.pendingBundle))
  );
}

export function isCapabilityBundleAppliedEvent(
  value: unknown,
): value is CapabilityBundleAppliedEvent {
  return (
    isRecord(value) &&
    isNonEmptyString(value.sessionId) &&
    typeof value.digest === 'string' &&
    isCapabilityBundleDigest(value.digest) &&
    (value.previousDigest === undefined ||
      (typeof value.previousDigest === 'string' &&
        isCapabilityBundleDigest(value.previousDigest))) &&
    typeof value.appliedAtTurn === 'number' &&
    Number.isSafeInteger(value.appliedAtTurn) &&
    value.appliedAtTurn >= 0
  );
}
