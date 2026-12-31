import { z } from 'zod';
import {
  parseChatAgentSentInfo,
  type ChatAgentSentInfo,
} from './input-delivery';

export const externalAgentSenderSchema = z.strictObject({
  kind: z.literal('external_agent'),
  connectionId: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  clientName: z.string().min(1).max(120),
  verified: z.boolean(),
  userId: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
});
export type ExternalAgentSender = z.infer<typeof externalAgentSenderSchema>;

export const managedDelegateSenderSchema = z.strictObject({
  kind: z.literal('managed_delegate'),
  delegationId: z.string().min(1).max(256),
  title: z.string().min(1).max(200),
});
export type ManagedDelegateSender = z.infer<typeof managedDelegateSenderSchema>;

export type ToolMessageSender = ExternalAgentSender | ManagedDelegateSender;

export type AgentSentInfo = ChatAgentSentInfo | ToolMessageSender;

export function isExternalAgentSent(
  info: AgentSentInfo,
): info is ExternalAgentSender {
  return 'kind' in info && info.kind === 'external_agent';
}

export function chatAgentSent(
  info: AgentSentInfo | undefined,
): ChatAgentSentInfo | undefined {
  return info && !('kind' in info) ? info : undefined;
}

const toolMessageSenderSchema = z.discriminatedUnion('kind', [
  externalAgentSenderSchema,
  managedDelegateSenderSchema,
]);

export function parseToolMessageSender(
  value: unknown,
): ToolMessageSender | null {
  const parsed = toolMessageSenderSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseAgentSentInfo(value: unknown): AgentSentInfo | null {
  return parseToolMessageSender(value) ?? parseChatAgentSentInfo(value) ?? null;
}

export function parseExternalAgentSender(
  value: unknown,
): ExternalAgentSender | null {
  const parsed = externalAgentSenderSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
