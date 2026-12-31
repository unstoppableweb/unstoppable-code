import { z } from 'zod';
import { canopyJsonValueSchemaWithin } from '../errors';

export const TURN_MCP_GRANT_HEADER = 'x-mcp-turn-grant';
export const WORKER_AGENT_TURN_MCP_SERVERS_MAX = 256;
const FOLDER_MAX = 4_096;
const TOOL_NAMES_MAX = 2_048;

const toolNames = z.array(z.string().min(1).max(512)).max(TOOL_NAMES_MAX);

const serverBase = {
  name: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  contentId: z.string().regex(/^[0-9a-f]{64}$/),
  policy: z
    .strictObject({
      enabled_tools: toolNames.optional(),
      disabled_tools: toolNames.optional(),
      default_tools_approval_mode: z.string().min(1).max(64).optional(),
      tools: canopyJsonValueSchemaWithin(65_536).optional(),
    })
    .optional(),
};

const routeUrl = z
  .string()
  .max(512)
  .regex(
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/(?:[A-Za-z0-9_-]+\/)*mcp\/proxy\/[A-Za-z0-9_-]{22}$/,
  )
  .refine((value) => Number(/:(\d+)\//.exec(value)?.[1]) <= 65_535);

export const WorkerAgentTurnMcpServerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...serverBase, kind: z.literal('route'), url: routeUrl }),
  z.strictObject({
    ...serverBase,
    kind: z.literal('launcher'),
    capabilityId: z.string().regex(/^[0-9a-f]{64}$/),
    routeId: z.string().regex(/^[0-9a-f]{32}\.[0-9a-f]{48}$/),
    temporaryFolder: z.string().min(1).max(FOLDER_MAX),
  }),
]);
export type WorkerAgentTurnMcpServer = z.output<
  typeof WorkerAgentTurnMcpServerSchema
>;

export const WorkerAgentTurnMcpServersSchema = z
  .array(WorkerAgentTurnMcpServerSchema)
  .max(WORKER_AGENT_TURN_MCP_SERVERS_MAX)
  .refine(
    (servers) =>
      new Set(servers.map(({ name }) => name)).size === servers.length,
    'Two MCP servers have the same name.',
  );

export const WorkerAgentTurnMcpLeaseSchema = z.strictObject({
  leaseId: z.uuid(),
  cwd: z.string().min(1).max(FOLDER_MAX),
  attended: z.boolean(),
});
export type WorkerAgentTurnMcpLease = z.output<
  typeof WorkerAgentTurnMcpLeaseSchema
>;

export const WorkerAgentTurnMcpServersReleaseRequestSchema = z.strictObject({
  kind: z.literal('owner.turn.mcpServers.release'),
  leaseId: z.uuid(),
});
export type WorkerAgentTurnMcpServersReleaseRequest = z.output<
  typeof WorkerAgentTurnMcpServersReleaseRequestSchema
>;
