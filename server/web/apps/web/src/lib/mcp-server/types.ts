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

export type ObjectJsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema';
  type: 'object';
  properties: Readonly<Record<string, JsonSchema>>;
  required: readonly string[];
  additionalProperties: false;
};

export type ServerAuthorizedToolContext = {
  server: HostedMcpServer;
  connection: {
    id: number;
    externalId: string;
    revision: number;
    status: 'active' | 'paused';
    expiresAt: Date | null;
    clientName: string;
    label: string | null;
    verified: boolean;
    createdAt: Date;
  };
  policy: ConnectionPolicy;
  grantedScopes: readonly string[];
  user: { id: number; externalId: string };
  clientId: string;
  origin: string;
  now: Date;
  db?: OAuthDb;
  openFeatureGates: ReadonlySet<string>;
  confirmation?: { pendingActionId: string };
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
  featureGates: readonly string[];
  hostSupport: { managed: boolean; connected: boolean; action: string } | null;
  hostFeatureGates: {
    managed: readonly string[];
    connected: readonly string[];
  } | null;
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
  parseInput: (raw: unknown) => ToolInputParseResult;
  prepare?: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<ToolPrepareResult>;
  authorizeCollection?: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<{ ok: true } | { ok: false; error: ToolError }>;
  reconcile?: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<McpToolResult | null>;
  handler: (
    input: unknown,
    context: ServerAuthorizedToolContext,
  ) => Promise<McpToolResult>;
};
