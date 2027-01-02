import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_RESUME_BUSY_REASON,
  CoreChatMessageSendParamsSchema,
  MAIN_HOSTED_OFFERS_SERVED,
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_HOST_REQUEST_OFFER_FLAGS_REVISION,
  WorkerAgentHostResultSchema,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { z } from 'zod';

const mode = z.enum(WORKER_AGENT_APPROVAL_MODES);

export const MAIN_HOSTED_OFFER = 'chatTurn.mainHosted.offer';

export type MainHostedOffer = Extract<
  WorkerAgentHostActionRequest,
  { kind: typeof MAIN_HOSTED_OFFER }
>;

export type PairedSender = NonNullable<MainHostedOffer['pairedSender']>;

export type MainHostedOfferAnswer = Extract<
  WorkerAgentHostResult,
  { status: typeof MAIN_HOSTED_OFFER }
>;

const NEVER_RUNS: ReadonlySet<string> = new Set([
  'chat_unserved',
  'stopped',
  'stop_lost',
  'sender_other_device',
  'session_gone',
  'worktree_removed',
  'agent_unhosted',
  'too_large',
  'file_gone',
  'file_refused',
  'files_unnamed_here',
]);

const COUNTED: ReadonlySet<string> = new Set([
  'cwd_unbound',
  'settings_changed',
  'not_admitted',
  'plan_mode_unsaid',
  'tools_unreadable',
  'sender_unknown',
  'fork_unsent',
  'files_unnamed',
  'file_unread',
  'files_changed',
]);

const PASSING_ERRORS: ReadonlySet<string> = new Set([
  'ChatTurnBusyError',
  'TurnAuthPreflightBlockedError',
  'ModelGatewayRefusedError',
  'SendCreditsRefusedError',
  'BackgroundServiceRefusedBeforeSaveError',
  'ModelHarnessAssignmentsRefusedBeforeSaveError',
  'ResourceGuardError',
  'AbortError',
]);
const PASSING_KINDS: ReadonlySet<string> = new Set([
  'unauthenticated',
  'conflict',
  'cancelled',
  'deadline_exceeded',
  'unavailable',
  'resource_exhausted',
]);

export function declineOf(error: unknown): MainHostedOfferAnswer['declined'] {
  if (error instanceof CanopyOutcomeUnknownError) return 'wait';
  if (!(error instanceof CanopyOperationError))
    return error instanceof Error && PASSING_ERRORS.has(error.name)
      ? 'wait'
      : undefined;
  const { kind } = error.payload;
  const reason = refusalOf(error)?.reason;
  if (reason === undefined) return PASSING_KINDS.has(kind) ? 'wait' : undefined;
  if (NEVER_RUNS.has(reason)) return 'never';
  if (COUNTED.has(reason)) return undefined;
  if (reason === 'chat_unread') return 'wait';
  return kind === 'capability_unavailable' && !STILL_QUEUED.has(reason)
    ? undefined
    : 'wait';
}

const NEVER_REASONS: ReadonlyMap<
  string,
  NonNullable<MainHostedOfferAnswer['reason']>
> = new Map([
  ['worktree_removed', 'folder_gone'],
  ['chat_unserved', 'chat_kind_unsupported'],
  ['session_gone', 'no_session'],
  ['too_large', 'no_session'],
]);

export function declinedAnswer(
  error: unknown,
  revision: number,
): Pick<MainHostedOfferAnswer, 'declined' | 'reason'> {
  const declined = declineOf(error);
  if (!declined) return {};
  const reason =
    declined === 'never' &&
    revision >= WORKER_AGENT_HOST_REQUEST_OFFER_FLAGS_REVISION
      ? NEVER_REASONS.get(refusalOf(error)?.reason ?? '')
      : undefined;
  return { declined, ...(reason && { reason }) };
}

export const claimedApprovalMode = mode.optional();

export const MAIN_HOSTED_ROW = { mainHosted: true } as const;

export const takesMainHostedOffers: boolean = MAIN_HOSTED_OFFERS_SERVED;

export function runsOffersOf(
  projectId: string,
  fromAnotherComputer = false,
): boolean {
  return (
    !isBotProjectId(projectId) &&
    (projectId !== PIPELINE_EDITOR_PROJECT_ID || !fromAnotherComputer)
  );
}

export function namesMainHostedRow(params: object): boolean {
  return ['mainHosted', 'mainClaims', 'pairedSender', 'saveOnly'].some(
    (field) => Reflect.get(params, field) !== undefined,
  );
}

export const SENDER_AGENT = 'sender_agent';

export const servesMainHostedRows = !CoreChatMessageSendParamsSchema.safeParse(
  MAIN_HOSTED_ROW,
).error?.issues.some(
  (issue) =>
    issue.code === 'unrecognized_keys' && issue.keys.includes('mainHosted'),
);

type PairingAnswer = Extract<
  WorkerAgentHostResult,
  { status: 'voice.pairing' }
>;

export function pairingAnswer(
  state: 'revoked' | 'other_run' | 'not_allowed',
): PairingAnswer {
  const plain: PairingAnswer = { status: 'voice.pairing', paired: false };
  if (state === 'not_allowed') return plain;
  const { data } = WorkerAgentHostResultSchema.safeParse({
    ...plain,
    reason: state,
  });
  return data?.status === 'voice.pairing' ? data : plain;
}

const refusal = z.object({
  reason: z.string(),
  approvalMode: mode.optional().catch(undefined),
  keptBy: z.string().optional().catch(undefined),
});

function refusalOf(error: unknown): z.output<typeof refusal> | undefined {
  return error instanceof CanopyOperationError
    ? refusal.safeParse(error.payload.details).data
    : undefined;
}

export function errorFacts(error: unknown): Record<string, unknown> {
  if (!(error instanceof CanopyOperationError))
    return { error: error instanceof Error ? error.name : 'unknown' };
  const { kind, code } = error.payload;
  const { reason, keptBy } = refusalOf(error) ?? {};
  return { kind, code, reason, ...(keptBy !== undefined && { keptBy }) };
}

export function allowedApprovalMode(
  error: unknown,
): z.output<typeof mode> | undefined {
  const refused = refusalOf(error);
  return refused?.reason === 'approval_widened'
    ? refused.approvalMode
    : undefined;
}

export async function throwBusyResume(error: unknown): Promise<never> {
  if (refusalOf(error)?.reason !== CORE_CHAT_RESUME_BUSY_REASON) throw error;
  const { ChatTurnBusyError } = await import('../services/chat-queue-access');
  throw new ChatTurnBusyError();
}

export function approvalWidened(
  approvalMode: z.output<typeof mode>,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message: 'The turn did not start.',
    details: { reason: 'approval_widened', approvalMode },
    retry: { kind: 'never' },
  });
}

const STILL_QUEUED: ReadonlySet<string> = new Set([
  'not_first',
  'foreground_held',
  SENDER_AGENT,
  'workflow_owner_unselected',
  'approval_unavailable',
  'approval_widened',
  'pairing_held',
  'pairing_unknown',
  'model_policy_unavailable',
  'host_unavailable',
  'choice_changed',
  'generation_superseded',
  'files_unnamed',
]);

export function isStillQueued(error: unknown): boolean {
  return STILL_QUEUED.has(refusalOf(error)?.reason ?? '');
}
