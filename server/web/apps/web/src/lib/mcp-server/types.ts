import type {
  ConfirmationClass,
  ConnectionPolicy,
  HostedMcpServer,
  OAuthDb,
  ToolAccess,
  ToolGroup,
} from '@/lib/oauth-server/contract';
import type { OAuthGroupScope } from '@/lib/oauth-server/scopes';
import type { McpToolResult, ToolError } from './tool-errors';

/**
 * Registry vocabulary for the hosted MCP servers. Normative source:
 * docs/planning/2026-10-12-web-mcp-server/contracts/tool-registry.md.
 */

export type HostKind = 'managed' | 'connected';

export type ToolServer = HostedMcpServer | readonly ['account', 'tasks'];
export type OrganizationRole = 'OWNER' | 'ADMIN' | 'MEMBER';
export type ShippingSlice = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7';
export type IdempotencyMode = 'inherent' | 'keyed' | 'none';
export type LapsedOrganization = 'allowed' | 'requires_teams';
export type BackingStatus = 'existing' | 'partial' | 'new';

export type ToolMarkers = {
  defaultOff: boolean;
  spendsCredits: boolean;
  sendsEmail: boolean;
  publicEffect: boolean;
  actsOnRemote: boolean;
};

export type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export type PagingDescriptor = {
  kind: 'cursor';
  defaultLimit: number;
  maxLimit: number;
  cursorType: 'UUID';
};

export type ServerTargetResolver = {
  argument: string;
  resourceKind: string;
  resolution: 'server_authoritative';
};

export type ConfirmationDescriptor = {
  class: ConfirmationClass;
  action: string;
  effects: readonly string[];
  targetResolvers: readonly ServerTargetResolver[];
  /** Input fields that make a call ask first under any policy, as `destructive` does. */
  askFirstFields?: readonly string[];
};

export type ParityTestReference =
  | { status: 'pending'; path: null; testCase: null }
  | { status: 'wired'; path: string; testCase: string };

export type ShippingPrecondition = {
  code: 'backing_capability' | 'idempotency_review';
  description: string;
};

export type JsonSchema = Readonly<Record<string, unknown>>;

export type ResolvedConfirmationTarget = {
  resourceKind: string;
  displayName: string;
};

export type ToolInputParseResult<
  Input extends Record<string, unknown> = Record<string, unknown>,
> = { ok: true; value: Input } | { ok: false; error: ToolError };

export type ToolPrepareResult =
  | { ok: true; resolvedTargets: ResolvedConfirmationTarget[] }
  | { ok: false; error: ToolError };

/** A Draft 2020-12 object schema that rejects undeclared keys. */
export type ObjectJsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema';
  type: 'object';
  properties: Readonly<Record<string, JsonSchema>>;
  required: readonly string[];
  additionalProperties: false;
};

/**
 * Minted by the endpoint from current authorization state for one call;
 * never accepted from tool arguments.
 */
export type ServerAuthorizedToolContext = {
  server: HostedMcpServer;
  connection: {
    id: number;
    externalId: string;
    revision: number;
    status: 'active' | 'paused';
    expiresAt: Date | null;
    clientName: string;
    /** The owner's own name for the connection; null for none. */
    label: string | null;
    verified: boolean;
    createdAt: Date;
  };
  policy: ConnectionPolicy;
  /** The current OAuth scope closure, derived from the live policy. */
  grantedScopes: readonly string[];
  user: { id: number; externalId: string };
  clientId: string;
  /** The canonical origin this connection serves on; public links are built from it. */
  origin: string;
  now: Date;
  /** Present only when this tool context is loaded inside the caller's transaction. */
  db?: OAuthDb;
  /** The gates open for this call, evaluated from live flags. */
  openFeatureGates: ReadonlySet<string>;
  /** Set only while the confirmation service is executing a claimed action. */
  confirmation?: { pendingActionId: string };
  /** The registry this request is served from. */
  registry: readonly ToolDefinition[];
};

export type ToolDefinition = {
  name: string;
  server: ToolServer;
  title: string;
  description: string;
  group: ToolGroup;
  access: ToolAccess;
  requiredScope: OAuthGroupScope;
  minOrganizationRole: OrganizationRole | null;
  lapsedOrganization: LapsedOrganization;
  backingStatus: BackingStatus;
  /** Tool-wide gates for host-less definitions. */
  featureGates: readonly string[];
  /** Supported routes and the sentence-case action used in support errors. */
  hostSupport: { managed: boolean; connected: boolean; action: string } | null;
  /** Gates evaluated independently for each supported route. */
  hostFeatureGates: {
    managed: readonly string[];
    connected: readonly string[];
  } | null;
  /** A capability a connected host must announce before dispatch. */
  requiredHostCapability: string | null;
  paging: PagingDescriptor | null;
  confirmation: ConfirmationDescriptor | null;
  requiresUserInteraction?: true;
  markers: ToolMarkers;
  annotations: ToolAnnotations;
  inputSchema: ObjectJsonSchema;
  outputSchema: ObjectJsonSchema;
  idempotency: IdempotencyMode;
  parityTestReference: ParityTestReference;
  shippingPreconditions: readonly ShippingPrecondition[];
  shippingSlice: ShippingSlice;
  /** Parses raw JSON before any service or confirmation adapter runs. */
  parseInput: (raw: unknown) => ToolInputParseResult;
  /** Resolves safe, server-authoritative target names for confirmation display. */
  prepare?: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<ToolPrepareResult>;
  /**
   * Re-authorizes a call only to return its already-recorded terminal
   * outcome, after the tool's own effect may have removed its target. The
   * confirmation service uses it instead of `prepare` on that path; it keeps
   * every check that does not need the removed row.
   */
  authorizeCollection?: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<{ ok: true } | { ok: false; error: ToolError }>;
  /** Reads or reconciles a previously accepted operation without replaying it. */
  reconcile?: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<McpToolResult | null>;
  /**
   * Runs the semantic service and validates its output. Callers validate the
   * raw arguments with `parseInput` before reaching this method.
   */
  handler: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<McpToolResult>;
};
