import { z } from 'zod';

const EpochMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const CoreChatTurnBillingChoiceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('default') }),
  z.strictObject({ kind: z.literal('subscription') }),
  z.strictObject({
    kind: z.literal('ai_credits'),
    scope: z.enum(['session', 'persistent']),
    activatedAt: EpochMs.optional(),
    resetsAt: EpochMs.optional(),
    modelId: z.string().min(1).max(256).optional(),
  }),
]);
export type CoreChatTurnBillingChoice = z.output<
  typeof CoreChatTurnBillingChoiceSchema
>;

export const CORE_CHAT_TURN_BILLING_SOURCES = [
  'subscription',
  'ai_credits',
  'account_proxy',
  'model_gateway',
  'pending',
] as const;
export type CoreChatTurnBillingSource =
  (typeof CORE_CHAT_TURN_BILLING_SOURCES)[number];

export const CORE_CHAT_TURN_NO_COMPOSER_SENDERS = [
  'usage-resume',
  'bot-resume',
  'watcher-delivery',
  'delegation',
  'managed-delegation',
  'split-agent',
  'automation-run',
  'builtin-gh-chat',
  'hook-chat',
  'rebase-conflict-chat',
  'github-hook',
  'voice',
  'agent-message',
] as const;
export type CoreChatTurnNoComposerSender =
  (typeof CORE_CHAT_TURN_NO_COMPOSER_SENDERS)[number];

export const CoreChatTurnComposerBillingSchema = z.strictObject({
  from: z.literal('composer'),
  displayed: z.enum(CORE_CHAT_TURN_BILLING_SOURCES),
  choice: CoreChatTurnBillingChoiceSchema,
});
export type CoreChatTurnComposerBilling = z.output<
  typeof CoreChatTurnComposerBillingSchema
>;

export const CoreChatTurnBillingSchema = z.discriminatedUnion('from', [
  CoreChatTurnComposerBillingSchema,
  z.strictObject({
    from: z.literal('no_composer'),
    sender: z.enum(CORE_CHAT_TURN_NO_COMPOSER_SENDERS),
  }),
]);
export type CoreChatTurnBilling = z.output<typeof CoreChatTurnBillingSchema>;

export const CHAT_CREDITS_REFUSAL_MESSAGES = {
  billing_ai_credits_unavailable:
    "Couldn't use credits for this message. Check your credits balance, or choose another provider for this chat.",
  billing_organization_refused:
    "Couldn't send this message for your organization. Ask an organization admin to check your access and its billing.",
} as const;

export function billedTurnRefusal<T extends string>(
  refusal: T,
  executionContext: string | undefined,
): T | 'billing_organization_refused' {
  return executionContext?.startsWith('org:')
    ? 'billing_organization_refused'
    : refusal;
}

export function chatCreditsPay(chat: {
  readonly choseCredits: boolean;
  readonly choseSubscription: boolean;
  readonly usesOwnLogin: boolean;
  readonly creditsForEveryChat: boolean;
}): boolean {
  return (
    !chat.choseSubscription &&
    !chat.usesOwnLogin &&
    (chat.choseCredits || chat.creditsForEveryChat)
  );
}

export interface ChatBillingFields {
  readonly aiCreditsRouting?: unknown;
  readonly subscriptionBillingOverride?: boolean | null;
}

function toMs(value: unknown): unknown {
  return typeof value === 'number' && value < 1e12
    ? Math.trunc(value * 1000)
    : value;
}

export function chatTurnBillingChoice(
  chat: ChatBillingFields,
  now: number,
): CoreChatTurnBillingChoice | undefined {
  if (chat.subscriptionBillingOverride === true)
    return { kind: 'subscription' };
  const routing = chat.aiCreditsRouting;
  if (
    typeof routing !== 'object' ||
    routing === null ||
    !('active' in routing) ||
    routing.active !== true
  )
    return { kind: 'default' };
  const field = (key: string): unknown => Reflect.get(routing, key);
  const scope = field('scope');
  const resetsAt = toMs(field('resetsAt'));
  if (scope !== 'persistent' && typeof resetsAt === 'number' && resetsAt <= now)
    return { kind: 'default' };
  const activatedAt = field('activatedAt');
  const modelId = field('modelId');
  const parsed = CoreChatTurnBillingChoiceSchema.safeParse({
    kind: 'ai_credits',
    scope,
    ...(activatedAt !== undefined && { activatedAt }),
    ...(resetsAt !== undefined && { resetsAt }),
    ...(modelId !== undefined && { modelId }),
  });
  return parsed.success ? parsed.data : undefined;
}

export function sameChatTurnBillingChoice(
  a: CoreChatTurnBillingChoice | undefined,
  b: CoreChatTurnBillingChoice | undefined,
): boolean {
  if (a === undefined || b === undefined || a.kind !== b.kind) return false;
  if (a.kind !== 'ai_credits' || b.kind !== 'ai_credits') return true;
  return (
    a.scope === b.scope &&
    (a.activatedAt ?? 0) === (b.activatedAt ?? 0) &&
    a.resetsAt === b.resetsAt &&
    a.modelId === b.modelId
  );
}
