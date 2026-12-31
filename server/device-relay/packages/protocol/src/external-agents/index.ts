import { z } from 'zod';
import type { HostedFirstPartyClient } from '../remote-control/security';

export const EXTERNAL_AGENT_SERVERS = ['account', 'tasks'] as const;
export type ExternalAgentServer = (typeof EXTERNAL_AGENT_SERVERS)[number];

export const EXTERNAL_AGENT_TOOL_GROUPS = [
  'account',
  'digests',
  'usage',
  'billing',
  'org',
  'library',
  'work',
  'memory',
  'tasks',
] as const;
export type ExternalAgentToolGroup =
  (typeof EXTERNAL_AGENT_TOOL_GROUPS)[number];

export const EXTERNAL_AGENT_ACCESS_LEVELS = [
  'read',
  'write',
  'destructive',
] as const;
export type ExternalAgentAccessLevel =
  (typeof EXTERNAL_AGENT_ACCESS_LEVELS)[number];

export const EXTERNAL_AGENT_DESTRUCTIVE_GROUPS = [
  'org',
  'library',
] as const satisfies readonly ExternalAgentToolGroup[];
export type ExternalAgentDestructiveGroup =
  (typeof EXTERNAL_AGENT_DESTRUCTIVE_GROUPS)[number];

export function isExternalAgentDestructiveGroup(
  group: string,
): group is ExternalAgentDestructiveGroup {
  return EXTERNAL_AGENT_DESTRUCTIVE_GROUPS.some(
    (candidate) => candidate === group,
  );
}

const UUID = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const ACCESS = z.enum(EXTERNAL_AGENT_ACCESS_LEVELS);

const accessGroupsSchema = z
  .partialRecord(z.enum(EXTERNAL_AGENT_TOOL_GROUPS), ACCESS)
  .superRefine((groups, context) => {
    for (const group of EXTERNAL_AGENT_TOOL_GROUPS) {
      if (
        groups[group] === 'destructive' &&
        !isExternalAgentDestructiveGroup(group)
      ) {
        context.addIssue({
          code: 'custom',
          path: [group],
          message: 'Destructive access is not available for this group.',
        });
      }
    }
  });

export const externalAgentAccessDecisionSchema = z.strictObject({
  groups: accessGroupsSchema,
  disabledTools: z.array(z.string().max(46)).max(128),
  enabledDefaultOff: z.array(z.string().max(46)).max(16),
  organizations: z.strictObject({
    mode: z.enum(['all', 'selected']),
    organizationIds: z.array(UUID).max(500),
  }),
  hosts: z.strictObject({
    managed: z.boolean(),
    connected: z.strictObject({
      mode: z.enum(['all', 'selected']),
      remoteIds: z.array(UUID).max(500),
    }),
    exposeNames: z.boolean(),
  }),
  durationDays: z.number().int().min(1).max(365).nullable(),
  textContentCompatibility: z.boolean().optional(),
});
export type ExternalAgentAccessDecision = z.infer<
  typeof externalAgentAccessDecisionSchema
>;

export const externalAgentAccessSchema = externalAgentAccessDecisionSchema.omit(
  { durationDays: true, textContentCompatibility: true },
);
export type ExternalAgentAccess = z.infer<typeof externalAgentAccessSchema>;

export const externalAgentDesktopSchema = z.strictObject({
  remoteId: UUID,
  hostCode: z.string().regex(/^[0-9abcdefghjkmnpqrstvwxyz]{10}$/),
  name: z.string().min(1).max(120),
  hostname: z.string().max(255).nullable(),
  connection: z.enum(['active', 'reconnecting', 'inactive']),
  lastSeenAt: z.iso.datetime().nullable(),
});
export type ExternalAgentDesktop = z.infer<typeof externalAgentDesktopSchema>;

export const externalAgentDesktopListSchema = z.strictObject({
  desktops: z.array(externalAgentDesktopSchema).max(100),
});
export type ExternalAgentDesktopList = z.infer<
  typeof externalAgentDesktopListSchema
>;

export const EXTERNAL_AGENT_COMPUTERS_MAX = 100;

export const externalAgentComputerSchema = z.strictObject({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  remoteId: z.uuid().nullable(),
  name: z.string().max(120),
  online: z.boolean(),
  agents: z.enum(['connected', 'not_connected', 'removal_pending']),
});
export type ExternalAgentComputer = z.infer<typeof externalAgentComputerSchema>;

export const externalAgentComputerListSchema = z.strictObject({
  computers: z
    .array(externalAgentComputerSchema)
    .max(EXTERNAL_AGENT_COMPUTERS_MAX),
});
export type ExternalAgentComputerList = z.infer<
  typeof externalAgentComputerListSchema
>;

export const externalAgentComputerConnectOutcomeSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({ status: z.literal('paired'), remoteId: z.uuid() }),
    z.strictObject({
      status: z.enum([
        'denied',
        'offline',
        'host_unsupported',
        'timeout',
        'cancelled',
        'busy',
        'capacity',
        'plan_required',
        'failed',
      ]),
    }),
  ],
);
export type ExternalAgentComputerConnectOutcome = z.infer<
  typeof externalAgentComputerConnectOutcomeSchema
>;

export const externalAgentComputerRemovalSchema = z.strictObject({
  status: z.enum(['removed', 'pending']),
});
export type ExternalAgentComputerRemoval = z.infer<
  typeof externalAgentComputerRemovalSchema
>;

export const externalAgentExpiryChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('keep') }),
  z.strictObject({ kind: z.literal('never') }),
  z.strictObject({
    kind: z.literal('days'),
    days: z.number().int().min(1).max(365),
  }),
]);
export type ExternalAgentExpiryChange = z.infer<
  typeof externalAgentExpiryChangeSchema
>;

export const EXTERNAL_AGENT_CONFIRMATION_CLASSES = [
  'profile',
  'settings',
  'membership',
  'sharing',
  'content',
  'task',
  'pipeline',
] as const;
export type ExternalAgentConfirmationClass =
  (typeof EXTERNAL_AGENT_CONFIRMATION_CLASSES)[number];

export const EXTERNAL_AGENT_CONFIRMATION_MODES = ['act', 'ask_first'] as const;
export type ExternalAgentConfirmationMode =
  (typeof EXTERNAL_AGENT_CONFIRMATION_MODES)[number];

export const externalAgentConfirmationChangeSchema = z.partialRecord(
  z.enum(EXTERNAL_AGENT_CONFIRMATION_CLASSES),
  z.enum(EXTERNAL_AGENT_CONFIRMATION_MODES),
);
export type ExternalAgentConfirmationChange = z.infer<
  typeof externalAgentConfirmationChangeSchema
>;

export const EXTERNAL_AGENT_LABEL_MAX_LENGTH = 60;

export const externalAgentLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(EXTERNAL_AGENT_LABEL_MAX_LENGTH)
  .refine((label) => !/\p{Cc}/u.test(label), {
    message: 'A label cannot contain control characters.',
  })
  .nullable();

export function externalAgentDisplayName(connection: {
  readonly clientName: string;
  readonly label: string | null;
}): string {
  return connection.label === null
    ? connection.clientName
    : `${connection.label} (${connection.clientName})`;
}

export const externalAgentAccessUpdateSchema = z.strictObject({
  revision: z.number().int().min(1),
  access: externalAgentAccessSchema,
  expiry: externalAgentExpiryChangeSchema,
  confirmation: externalAgentConfirmationChangeSchema.optional(),
  textContentCompatibility: z.boolean().optional(),
  label: externalAgentLabelSchema.optional(),
});
export type ExternalAgentAccessUpdate = z.infer<
  typeof externalAgentAccessUpdateSchema
>;

export const externalAgentRevisionSchema = z.strictObject({
  revision: z.number().int().min(1),
});
export type ExternalAgentRevision = z.infer<typeof externalAgentRevisionSchema>;

export type ExternalAgentToolMarkers = {
  spendsCredits: boolean;
  sendsEmail: boolean;
  publicEffect: boolean;
  actsOnRemote: boolean;
};

export type ExternalAgentAccessTool = {
  name: string;
  title: string;
  access: 'read' | 'write';
  defaultOff: boolean;
  markers: ExternalAgentToolMarkers;
  hosts: { managed: boolean; connected: boolean } | null;
};

export type ExternalAgentAccessGroup = {
  id: ExternalAgentToolGroup;
  label: string;
  description: string;
  writable: boolean;
  destructive: boolean;
  destructiveTools: string[];
  writeUnavailableReason: string | null;
  minimum: 'off' | 'read';
  unavailableReason: string | null;
  tools: ExternalAgentAccessTool[];
};

export type ExternalAgentOrganization = {
  id: string;
  name: string;
  roleLine: string;
  personal: boolean;
  unavailableReason: string | null;
};

export const EXTERNAL_AGENT_ORGANIZATION_NOT_ALLOWED_REASON =
  "This organization's owner doesn't allow outside agents.";

export type ExternalAgentConnectionStatus = 'active' | 'paused' | 'expired';

export type ExternalAgentAccessSummary = {
  read: ExternalAgentToolGroup[];
  write: ExternalAgentToolGroup[];
  destructive: ExternalAgentToolGroup[];
  organizations: 'all' | number | null;
  desktops: 'all' | number | null;
  managed: boolean | null;
};

export type ExternalAgentConnectionSummary = {
  id: string;
  server: ExternalAgentServer;
  clientName: string;
  label: string | null;
  verified: boolean;
  status: ExternalAgentConnectionStatus;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  access: ExternalAgentAccessSummary;
  firstPartyClient?: HostedFirstPartyClient;
};

export type ExternalAgentServerAddress = {
  server: ExternalAgentServer;
  url: string;
};

export type ExternalAgentNotice = {
  kind: 'connected' | 'widened';
  connectionId: string;
  clientName: string;
  label: string | null;
  server: ExternalAgentServer;
  at: string;
};

export type ExternalAgentWaitingAction = {
  pendingActionId: string;
  connectionId: string;
  clientName: string;
  label: string | null;
  server: ExternalAgentServer;
  action: string;
  requestedAt: string;
  decisionExpiresAt: string;
};

export type ExternalAgentsOverview = {
  notices: ExternalAgentNotice[];
  waiting: ExternalAgentWaitingAction[];
  servers: ExternalAgentServerAddress[];
  cursorClientId: string;
  connections: ExternalAgentConnectionSummary[];
};

export type ExternalAgentActivityTarget = {
  kind: 'organization' | 'project' | 'remote' | 'task';
  id: string;
  label: string | null;
};

export type ExternalAgentActivityItem = {
  at: string;
  tool: string;
  toolTitle: string | null;
  targets: ExternalAgentActivityTarget[];
  outcome: 'success' | 'error';
  outcomeCode: string | null;
};

export type ExternalAgentConnectionDetail = ExternalAgentConnectionSummary & {
  revision: number;
  from: string | null;
  returnsTo: string;
  loopback: boolean;
  groups: ExternalAgentAccessGroup[];
  current: ExternalAgentAccess;
  organizations: ExternalAgentOrganization[];
  remoteControlEnabled: boolean;
  maxTools: number;
  activity: ExternalAgentActivityItem[];
  confirmationClasses: ExternalAgentConfirmationClass[];
  confirmation: Record<
    ExternalAgentConfirmationClass,
    ExternalAgentConfirmationMode
  >;
  waiting: ExternalAgentWaitingAction[];
  textContentCompatibility: boolean;
};

export const EXTERNAL_AGENT_PENDING_ACTION_STATUSES = [
  'pending',
  'confirmed',
  'executed',
  'failed',
  'declined',
  'expired',
] as const;
export type ExternalAgentPendingActionStatus =
  (typeof EXTERNAL_AGENT_PENDING_ACTION_STATUSES)[number];

export type ExternalAgentToolResult = {
  resultType: 'complete';
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
};

export type ExternalAgentPendingAction = {
  pendingActionId: string;
  connectionId: string;
  server: ExternalAgentServer;
  clientName: string;
  label: string | null;
  clientVerified: boolean;
  toolName: string;
  confirmation: {
    class: ExternalAgentConfirmationClass | 'destructive';
    action: string;
    effects: string[];
    resolvedTargets: { resourceKind: string; displayName: string }[];
  };
  status: ExternalAgentPendingActionStatus;
  arguments: Record<string, unknown> | null;
  requestedAt: string;
  decisionExpiresAt: string;
  confirmedAt: string | null;
  terminalAt: string | null;
  outcomeExpiresAt: string | null;
  outcome: ExternalAgentToolResult | null;
};

export const externalAgentPendingActionDecisionSchema = z.strictObject({
  pendingActionId: UUID,
  decision: z.enum(['confirm', 'decline']),
});
export type ExternalAgentPendingActionDecision = z.infer<
  typeof externalAgentPendingActionDecisionSchema
>;

export type ExternalAgentWaitingCount = { count: number };

export const EXTERNAL_AGENT_ERRORS = [
  'not_found',
  'conflict',
  'expired',
  'invalid_policy',
  'invalid_request',
  'failed_precondition',
] as const;
export type ExternalAgentError = (typeof EXTERNAL_AGENT_ERRORS)[number];
