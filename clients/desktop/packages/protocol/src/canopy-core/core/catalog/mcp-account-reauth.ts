import { z } from 'zod';

export const MCP_ACCOUNT_REAUTH_MARKS_MAX = 1000;

const MarkId = z.string().min(1).max(512);

export const McpAccountReauthMarkSchema = z.strictObject({
  serverId: MarkId,
  configId: MarkId,
  routeId: MarkId,
  reauthRequired: z.boolean(),
});
export type McpAccountReauthMark = z.output<typeof McpAccountReauthMarkSchema>;

export const McpAccountReauthReportSchema = z.strictObject({
  replace: z.boolean(),
  marks: z.array(McpAccountReauthMarkSchema).max(MCP_ACCOUNT_REAUTH_MARKS_MAX),
});
export type McpAccountReauthReport = z.output<
  typeof McpAccountReauthReportSchema
>;
