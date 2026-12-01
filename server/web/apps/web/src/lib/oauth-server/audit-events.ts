import { isIP } from 'node:net';
import { AgentConnectionEventType } from '../../../generated/client';
import {
  CORE_ERROR_KINDS,
  MANAGED_HOST,
  TOOL_ACCESS,
  TOOL_GROUPS,
  TOOL_NAME_PATTERN,
  isCanonicalUuid,
  type AuditSubject,
  type CoreErrorKind,
  type OAuthDb,
  type PolicyIssue,
  type ToolAccess,
  type ToolGroup,
} from './contract';

export type AgentAuditTarget =
  | { kind: 'organization'; organizationId: string }
  | {
      kind: 'project';
      projectId: string;
      host: string;
    }
  | { kind: 'remote'; remoteId: string }
  | { kind: 'task'; taskId: string; remoteId?: string };

export const MCP_PROTOCOL_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

export type AuditOutcomeCode = CoreErrorKind | 'ok';

export const PENDING_ACTION_STATUSES = [
  'pending',
  'confirmed',
  'executed',
  'failed',
  'declined',
  'expired',
] as const;
export type PendingActionAuditStatus = (typeof PENDING_ACTION_STATUSES)[number];

export const PENDING_ACTION_DECISION_SOURCES = [
  'person',
  'client',
  'system',
] as const;
export type PendingActionDecisionSource =
  (typeof PENDING_ACTION_DECISION_SOURCES)[number];

/**
 * The only shape `AgentConnectionEvent.details` may take. No prompts,
 * arguments, paths, credentials, OAuth state or free-form error text.
 */
export type AgentConnectionAuditDetails = {
  userId: string;
  actorUserId?: string;
  clientId: string;
  toolGroup?: ToolGroup;
  access?: ToolAccess;
  targets?: AgentAuditTarget[];
  argumentDigest?: string;
  durationMs?: number;
  requestId?: string;
  protocolVersion?: McpProtocolVersion;
  /** How a call's connected host was reached; absent without one. */
  route?: McpCallRoute;
  coarseIp?: string;
  accessWidened?: boolean;
  pendingActionId?: string;
  pendingActionStatus?: PendingActionAuditStatus;
  decisionSource?: PendingActionDecisionSource;
  reason?: 'tasks_surface_replaced';
  outcomeCode: AuditOutcomeCode;
};

export const MCP_CALL_ROUTES = ['direct', 'portal'] as const;
export type McpCallRoute = (typeof MCP_CALL_ROUTES)[number];

export const AUDIT_DETAILS_MAX_BYTES = 8 * 1024;
export const AUDIT_TARGETS_MAX = 16;
export const AUDIT_DURATION_MAX_MS = 600_000;

const DETAIL_KEYS = new Set([
  'userId',
  'actorUserId',
  'clientId',
  'toolGroup',
  'access',
  'targets',
  'argumentDigest',
  'durationMs',
  'requestId',
  'protocolVersion',
  'route',
  'coarseIp',
  'accessWidened',
  'pendingActionId',
  'pendingActionStatus',
  'decisionSource',
  'reason',
  'outcomeCode',
]);

/** Present on, and only on, `MCP_CALL_COMPLETED`. */
const CALL_ONLY_KEYS = [
  'toolGroup',
  'access',
  'argumentDigest',
  'durationMs',
  'requestId',
  'protocolVersion',
] as const;

const ORGANIZATION_EVENTS = new Set<AgentConnectionEventType>([
  AgentConnectionEventType.ORGANIZATION_INCLUDED,
  AgentConnectionEventType.ORGANIZATION_ACCESS_REMOVED,
]);

const PENDING_ACTION_EVENTS = new Set<AgentConnectionEventType>([
  AgentConnectionEventType.PENDING_ACTION_CREATED,
  AgentConnectionEventType.PENDING_ACTION_TRANSITION,
]);

const TASKS_SURFACE_REPLACEMENT_EVENTS = new Set<AgentConnectionEventType>([
  AgentConnectionEventType.STATUS_CHANGED,
  AgentConnectionEventType.TOKEN_FAMILY_REVOKED,
]);

const HEX64_PATTERN = /^[0-9a-f]{64}$/;

export class AuditDetailsError extends Error {
  readonly issues: readonly PolicyIssue[];

  constructor(issues: readonly PolicyIssue[]) {
    super(
      `Invalid agent connection audit details: ${issues
        .map((issue) => `${issue.path} ${issue.code}`)
        .join(', ')}`,
    );
    this.name = 'AuditDetailsError';
    this.issues = issues;
  }
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((candidate) => candidate === value);
}

function validateTarget(
  target: AgentAuditTarget,
  path: string,
  issues: PolicyIssue[],
): void {
  const uuid = (value: unknown, field: string) => {
    if (typeof value !== 'string' || !isCanonicalUuid(value)) {
      issues.push({ path: `${path}.${field}`, code: 'invalid_uuid' });
    }
  };
  const allowed: Record<AgentAuditTarget['kind'], readonly string[]> = {
    organization: ['kind', 'organizationId'],
    project: ['kind', 'projectId', 'host'],
    remote: ['kind', 'remoteId'],
    task: ['kind', 'taskId', 'remoteId'],
  };
  if (!isOneOf(['organization', 'project', 'remote', 'task'], target.kind)) {
    issues.push({ path: `${path}.kind`, code: 'unknown_kind' });
    return;
  }
  for (const key of Object.keys(target)) {
    if (!allowed[target.kind].includes(key)) {
      issues.push({ path: `${path}.${key}`, code: 'unknown_key' });
    }
  }
  switch (target.kind) {
    case 'organization':
      uuid(target.organizationId, 'organizationId');
      return;
    case 'remote':
      uuid(target.remoteId, 'remoteId');
      return;
    case 'task':
      uuid(target.taskId, 'taskId');
      if (target.remoteId !== undefined) uuid(target.remoteId, 'remoteId');
      return;
    case 'project':
      uuid(target.projectId, 'projectId');
      if (target.host !== MANAGED_HOST) uuid(target.host, 'host');
  }
}

function validateCallFields(
  isCall: boolean,
  details: AgentConnectionAuditDetails,
  issues: PolicyIssue[],
): void {
  for (const key of CALL_ONLY_KEYS) {
    const present = details[key] !== undefined;
    if (isCall && !present) issues.push({ path: key, code: 'required' });
    if (!isCall && present) issues.push({ path: key, code: 'forbidden' });
  }
  if (
    details.toolGroup !== undefined &&
    !isOneOf(TOOL_GROUPS, details.toolGroup)
  ) {
    issues.push({ path: 'toolGroup', code: 'unknown_group' });
  }
  if (details.access !== undefined && !isOneOf(TOOL_ACCESS, details.access)) {
    issues.push({ path: 'access', code: 'unknown_access' });
  }
  if (
    details.argumentDigest !== undefined &&
    !HEX64_PATTERN.test(details.argumentDigest)
  ) {
    issues.push({ path: 'argumentDigest', code: 'invalid_digest' });
  }
  if (
    details.durationMs !== undefined &&
    (!Number.isInteger(details.durationMs) ||
      details.durationMs < 0 ||
      details.durationMs > AUDIT_DURATION_MAX_MS)
  ) {
    issues.push({ path: 'durationMs', code: 'out_of_range' });
  }
  if (details.requestId !== undefined && !isCanonicalUuid(details.requestId)) {
    issues.push({ path: 'requestId', code: 'invalid_uuid' });
  }
  if (
    details.protocolVersion !== undefined &&
    !isOneOf(MCP_PROTOCOL_VERSIONS, details.protocolVersion)
  ) {
    issues.push({ path: 'protocolVersion', code: 'unknown_version' });
  }
  if (details.route !== undefined) {
    if (!isCall) issues.push({ path: 'route', code: 'forbidden' });
    if (!isOneOf(MCP_CALL_ROUTES, details.route)) {
      issues.push({ path: 'route', code: 'unknown_route' });
    }
  }
  if (
    details.coarseIp !== undefined &&
    (details.coarseIp.length > 64 || !isCoarseNetwork(details.coarseIp))
  ) {
    issues.push({ path: 'coarseIp', code: 'invalid_network' });
  }
}

function validateTargets(
  eventType: AgentConnectionEventType,
  isCall: boolean,
  details: AgentConnectionAuditDetails,
  issues: PolicyIssue[],
): void {
  const isOrganizationEvent = ORGANIZATION_EVENTS.has(eventType);
  const targetsAllowed =
    isCall || isOrganizationEvent || PENDING_ACTION_EVENTS.has(eventType);
  if (details.targets === undefined) {
    if (isCall || isOrganizationEvent) {
      issues.push({ path: 'targets', code: 'required' });
    }
  } else if (!targetsAllowed) {
    issues.push({ path: 'targets', code: 'forbidden' });
  } else {
    if (details.targets.length > AUDIT_TARGETS_MAX) {
      issues.push({ path: 'targets', code: 'too_many' });
    }
    const seen = new Set<string>();
    details.targets.forEach((target, index) => {
      const path = `targets.${index}`;
      validateTarget(target, path, issues);
      if (isOrganizationEvent && target.kind !== 'organization') {
        issues.push({ path: `${path}.kind`, code: 'organization_only' });
      }
      const key = JSON.stringify(target);
      if (seen.has(key)) issues.push({ path, code: 'duplicate' });
      seen.add(key);
    });
  }
}

function validatePendingActionFields(
  eventType: AgentConnectionEventType,
  details: AgentConnectionAuditDetails,
  issues: PolicyIssue[],
): void {
  const isPendingActionEvent = PENDING_ACTION_EVENTS.has(eventType);
  const isTransition =
    eventType === AgentConnectionEventType.PENDING_ACTION_TRANSITION;

  if (details.pendingActionId === undefined) {
    if (isPendingActionEvent) {
      issues.push({ path: 'pendingActionId', code: 'required' });
    }
  } else {
    if (!isPendingActionEvent) {
      issues.push({ path: 'pendingActionId', code: 'forbidden' });
    }
    if (!isCanonicalUuid(details.pendingActionId)) {
      issues.push({ path: 'pendingActionId', code: 'invalid_uuid' });
    }
  }

  if (details.pendingActionStatus === undefined) {
    if (isPendingActionEvent) {
      issues.push({ path: 'pendingActionStatus', code: 'required' });
    }
  } else {
    if (!isPendingActionEvent) {
      issues.push({ path: 'pendingActionStatus', code: 'forbidden' });
    }
    if (!isOneOf(PENDING_ACTION_STATUSES, details.pendingActionStatus)) {
      issues.push({ path: 'pendingActionStatus', code: 'unknown_status' });
    }
  }

  if (details.decisionSource === undefined) {
    if (isTransition) {
      issues.push({ path: 'decisionSource', code: 'required' });
    }
  } else {
    if (!isTransition) {
      issues.push({ path: 'decisionSource', code: 'forbidden' });
    }
    if (!isOneOf(PENDING_ACTION_DECISION_SOURCES, details.decisionSource)) {
      issues.push({ path: 'decisionSource', code: 'unknown_source' });
    }
  }
}

/**
 * Every rule `AgentConnectionAuditDetails` carries, for one event type.
 * Returns the problems found; an empty list means the details may be stored.
 */
export function validateAuditDetails(
  eventType: AgentConnectionEventType,
  details: AgentConnectionAuditDetails,
): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  for (const key of Object.keys(details)) {
    if (!DETAIL_KEYS.has(key)) issues.push({ path: key, code: 'unknown_key' });
  }
  if (!isCanonicalUuid(details.userId)) {
    issues.push({ path: 'userId', code: 'invalid_uuid' });
  }
  if (
    details.actorUserId !== undefined &&
    !isCanonicalUuid(details.actorUserId)
  ) {
    issues.push({ path: 'actorUserId', code: 'invalid_uuid' });
  }
  if (
    eventType === AgentConnectionEventType.ORGANIZATION_ACCESS_REMOVED &&
    details.actorUserId === undefined
  ) {
    issues.push({ path: 'actorUserId', code: 'required' });
  }
  if (
    typeof details.clientId !== 'string' ||
    details.clientId.length === 0 ||
    details.clientId.length > 2048
  ) {
    issues.push({ path: 'clientId', code: 'invalid_length' });
  }
  if (
    details.outcomeCode !== 'ok' &&
    !isOneOf(CORE_ERROR_KINDS, details.outcomeCode)
  ) {
    issues.push({ path: 'outcomeCode', code: 'unknown_outcome' });
  }
  if (details.reason !== undefined) {
    if (details.reason !== 'tasks_surface_replaced') {
      issues.push({ path: 'reason', code: 'unknown_reason' });
    }
    if (!TASKS_SURFACE_REPLACEMENT_EVENTS.has(eventType)) {
      issues.push({ path: 'reason', code: 'forbidden' });
    }
  }

  const isCall = eventType === AgentConnectionEventType.MCP_CALL_COMPLETED;
  validatePendingActionFields(eventType, details, issues);
  validateCallFields(isCall, details, issues);
  validateTargets(eventType, isCall, details, issues);
  if (details.accessWidened !== undefined) {
    if (typeof details.accessWidened !== 'boolean') {
      issues.push({ path: 'accessWidened', code: 'invalid_type' });
    }
    if (eventType !== AgentConnectionEventType.POLICY_CHANGED) {
      issues.push({ path: 'accessWidened', code: 'forbidden' });
    }
  }
  if (
    Buffer.byteLength(JSON.stringify(details), 'utf8') > AUDIT_DETAILS_MAX_BYTES
  ) {
    issues.push({ path: '', code: 'too_large' });
  }
  return issues;
}

export type RecordConnectionEventInput = {
  agentConnectionId: number;
  eventType: AgentConnectionEventType;
  revision?: number | null;
  toolName?: string | null;
  details: AgentConnectionAuditDetails;
};

/**
 * Insert one bounded audit event in the caller's transaction. Invalid input is
 * a programming error, so it throws `AuditDetailsError` rather than storing a
 * malformed or oversized row.
 */
export async function recordConnectionEvent(
  tx: OAuthDb,
  input: RecordConnectionEventInput,
): Promise<void> {
  const issues = validateAuditDetails(input.eventType, input.details);
  const revision = input.revision ?? null;
  if (revision !== null && (!Number.isInteger(revision) || revision < 1)) {
    issues.push({ path: 'revision', code: 'out_of_range' });
  }
  const toolName = input.toolName ?? null;
  if (toolName !== null && !TOOL_NAME_PATTERN.test(toolName)) {
    issues.push({ path: 'toolName', code: 'invalid_tool_name' });
  }
  if (issues.length > 0) throw new AuditDetailsError(issues);
  await tx.agentConnectionEvent.create({
    data: {
      agentConnectionId: input.agentConnectionId,
      eventType: input.eventType,
      revision,
      toolName,
      details: input.details,
    },
  });
}

/** Details for a non-call event: the subject snapshots plus an outcome. */
export function lifecycleAuditDetails(
  subject: AuditSubject,
  outcomeCode: AuditOutcomeCode = 'ok',
  extra: Pick<
    AgentConnectionAuditDetails,
    'actorUserId' | 'targets' | 'accessWidened' | 'reason'
  > = {},
): AgentConnectionAuditDetails {
  return {
    userId: subject.userExternalId,
    clientId: subject.clientId,
    ...extra,
    outcomeCode,
  };
}

function expandIpv6(address: string): number[] | null {
  let text = address.toLowerCase();
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const lastPart = text.slice(lastColon + 1);
  if (lastPart.includes('.')) {
    if (isIP(lastPart) !== 4) return null;
    const [a, b, c, d] = lastPart.split('.').map(Number);
    tail = [(a << 8) | b, (c << 8) | d];
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) =>
    part === '' ? [] : part.split(':').map((hextet) => parseInt(hextet, 16));
  const head = parse(halves[0] ?? '');
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null;
  const hextets = [...head, ...Array<number>(fill).fill(0), ...rest];
  if (tail.length > 0) hextets.splice(6, 2, ...tail);
  return hextets.length === 8 && hextets.every(Number.isFinite)
    ? hextets
    : null;
}

/**
 * The coarse network recorded for an address: IPv4 `/24`, IPv6 `/48`
 * (IPv4-mapped IPv6 is treated as IPv4). Null when `ip` is not an address.
 * The raw address itself is never stored.
 */
export function coarseNetworkForIp(ip: string): string | null {
  const version = isIP(ip);
  if (version === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return `${a}.${b}.${c}.0/24`;
  }
  if (version !== 6) return null;
  const hextets = expandIpv6(ip);
  if (!hextets) return null;
  const isMappedIpv4 =
    hextets.slice(0, 5).every((hextet) => hextet === 0) &&
    hextets[5] === 0xffff;
  if (isMappedIpv4) {
    const high = hextets[6] ?? 0;
    const low = hextets[7] ?? 0;
    return `${high >> 8}.${high & 0xff}.${low >> 8}.0/24`;
  }
  const kept = hextets.slice(0, 3);
  while (kept.length > 0 && kept[kept.length - 1] === 0) kept.pop();
  return `${kept.map((hextet) => hextet.toString(16)).join(':')}::/48`;
}

/** Whether `value` is exactly a network `coarseNetworkForIp` would produce. */
export function isCoarseNetwork(value: string): boolean {
  const slash = value.lastIndexOf('/');
  if (slash < 0) return false;
  const address = value.slice(0, slash);
  const prefix = value.slice(slash + 1);
  if (prefix === '24') {
    return isIP(address) === 4 && coarseNetworkForIp(address) === value;
  }
  if (prefix === '48') {
    return isIP(address) === 6 && coarseNetworkForIp(address) === value;
  }
  return false;
}
