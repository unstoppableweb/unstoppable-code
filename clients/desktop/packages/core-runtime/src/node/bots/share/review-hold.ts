export interface ReviewHoldAction {
  readonly type: string;
  readonly pipelineId?: string;
  readonly pipelineSource?: string;
}

export interface ReviewHoldActivity {
  readonly reviewHold?: string;
  readonly updatedAt: string;
  readonly sharedBotImport?: object;
  readonly action: ReviewHoldAction;
}

export interface ReviewHoldUpdateRequest {
  readonly action?: ReviewHoldAction;
  readonly enabled?: boolean;
  readonly reviewedRevision?: string;
  readonly reviewedWorkflowText?: string;
}

export type StoredWorkflowTextReader = (pipelineId: string) => string | null;

export const SHARED_BOT_REVIEW_HOLD = 'shared-bot';

export const BOT_TEMPLATE_REVIEW_HOLD = 'bot-template';

export type ReviewHoldKind =
  | typeof SHARED_BOT_REVIEW_HOLD
  | typeof BOT_TEMPLATE_REVIEW_HOLD;

export function readReviewHold(value: unknown): ReviewHoldKind | undefined {
  if (value === undefined) return undefined;
  return value === BOT_TEMPLATE_REVIEW_HOLD
    ? BOT_TEMPLATE_REVIEW_HOLD
    : SHARED_BOT_REVIEW_HOLD;
}

export const REVIEW_HOLD_RUN_MESSAGE =
  'This routine came with a shared Bot. Review it and turn it on before it runs.';

export const REVIEW_HOLD_TURN_ON_MESSAGE =
  'This routine came with a shared Bot. Only you can turn it on, in the app, after reviewing it.';

export const REVIEW_HOLD_OWN_RUN_MESSAGE =
  'This runs a workflow that came with a shared Bot. Review the workflow and turn this on before it runs.';

export const REVIEW_HOLD_OWN_TURN_ON_MESSAGE =
  'This runs a workflow that came with a shared Bot. Only you can turn it on, in the app, after reviewing the workflow.';

export const REVIEW_HOLD_ACTION_MESSAGE =
  'This routine came with a shared Bot. It stays a chat routine until you turn it on.';

export const TEMPLATE_HOLD_RUN_MESSAGE =
  'This routine came with the Bot’s template. Review it and turn it on before it runs.';

export const TEMPLATE_HOLD_TURN_ON_MESSAGE =
  'This routine came with the Bot’s template. Only you can turn it on, in the app, after reviewing it.';

export const TEMPLATE_HOLD_ACTION_MESSAGE =
  'This routine came with the Bot’s template. It stays a chat routine until you turn it on.';

export const REVIEW_HOLD_REVIEW_FIRST_MESSAGE =
  'Open this routine and review it, then turn it on.';

export const REVIEW_HOLD_CHANGED_MESSAGE =
  'This schedule changed. Review it again, then turn it on.';

export const REVIEW_HOLD_WORKFLOW_MESSAGE =
  'This workflow came with a shared Bot. Review it and turn its routine on first.';

export const REVIEW_HOLD_UNFINISHED_MESSAGE =
  'This workflow came with a shared Bot that didn’t finish adding or updating. Add or update the Bot again, or delete this workflow.';

export const REVIEW_HOLD_WORKFLOW_ACTION_MESSAGE =
  'This runs a workflow that came with a shared Bot. It keeps that workflow until you turn it on.';

export const REVIEW_HOLD_SAVE_MESSAGE =
  'This runs a workflow that came with a shared Bot. Review the workflow, then use the switch to turn this on. Save other changes with it off.';

export const REVIEW_HOLD_MOVE_MESSAGE =
  'This runs a workflow that came with a shared Bot. Review the workflow and turn this on before you move it.';

export const REVIEW_HOLD_DELETE_MESSAGE =
  'This workflow came with a shared Bot. Review it and turn this on before you remove it, or delete the workflow.';

export const SHARED_BOT_WORKFLOW_ID_PREFIX = 'b07b07b0';

export function isSharedBotWorkflowId(pipelineId: string): boolean {
  return pipelineId.startsWith(`${SHARED_BOT_WORKFLOW_ID_PREFIX}-`);
}

export function isReviewHeld(activity: {
  readonly reviewHold?: unknown;
}): boolean {
  return activity.reviewHold !== undefined;
}

function isTemplateHeld({
  reviewHold,
}: Pick<ReviewHoldActivity, 'reviewHold'>): boolean {
  return readReviewHold(reviewHold) === BOT_TEMPLATE_REVIEW_HOLD;
}

function cameWithSharedBot({
  sharedBotImport,
}: Pick<ReviewHoldActivity, 'sharedBotImport'>): boolean {
  return sharedBotImport !== undefined;
}

export function reviewHoldRunMessage(
  activity: Pick<ReviewHoldActivity, 'reviewHold' | 'sharedBotImport'>,
): string {
  if (isTemplateHeld(activity)) return TEMPLATE_HOLD_RUN_MESSAGE;
  return cameWithSharedBot(activity)
    ? REVIEW_HOLD_RUN_MESSAGE
    : REVIEW_HOLD_OWN_RUN_MESSAGE;
}

export function reviewHoldUpdateRefusal(
  activity: ReviewHoldActivity,
  request: ReviewHoldUpdateRequest,
  personEditor: boolean,
  storedWorkflowText: StoredWorkflowTextReader,
): string | null {
  if (!isReviewHeld(activity)) return null;
  const { action: stored } = activity;
  if (stored.type === 'worktree_pipeline') {
    const next = request.action;
    if (
      next !== undefined &&
      (next.type !== 'worktree_pipeline' ||
        next.pipelineId !== stored.pipelineId ||
        (next.pipelineSource !== stored.pipelineSource &&
          (stored.pipelineSource !== undefined ||
            next.pipelineSource !== 'user')))
    )
      return REVIEW_HOLD_WORKFLOW_ACTION_MESSAGE;
    if (
      request.enabled === true &&
      personEditor &&
      Object.entries(request).some(
        ([key, value]) =>
          value !== undefined &&
          key !== 'id' &&
          key !== 'enabled' &&
          key !== 'reviewedRevision' &&
          key !== 'reviewedWorkflowText',
      )
    )
      return REVIEW_HOLD_SAVE_MESSAGE;
  } else if (
    request.action !== undefined &&
    request.action.type !== 'app_advisor_prompt'
  )
    return isTemplateHeld(activity)
      ? TEMPLATE_HOLD_ACTION_MESSAGE
      : REVIEW_HOLD_ACTION_MESSAGE;
  if (request.enabled === true && !personEditor)
    return isTemplateHeld(activity)
      ? TEMPLATE_HOLD_TURN_ON_MESSAGE
      : cameWithSharedBot(activity)
        ? REVIEW_HOLD_TURN_ON_MESSAGE
        : REVIEW_HOLD_OWN_TURN_ON_MESSAGE;
  if (request.enabled === true) {
    if (request.reviewedRevision === undefined)
      return REVIEW_HOLD_REVIEW_FIRST_MESSAGE;
    if (request.reviewedRevision !== activity.updatedAt)
      return REVIEW_HOLD_CHANGED_MESSAGE;
    if (stored.type === 'worktree_pipeline') {
      if (request.reviewedWorkflowText === undefined)
        return REVIEW_HOLD_REVIEW_FIRST_MESSAGE;
      if (
        stored.pipelineId === undefined ||
        request.reviewedWorkflowText !== storedWorkflowText(stored.pipelineId)
      )
        return REVIEW_HOLD_CHANGED_MESSAGE;
    }
  }
  return null;
}

export function sharedBotUpdateAction<Action extends { readonly type: string }>(
  stored: Action,
  next: Action,
): Action {
  if (
    stored.type !== 'app_advisor_prompt' ||
    next.type !== 'app_advisor_prompt'
  )
    return next;
  const merged: Record<string, unknown> = { ...stored, ...next };
  const chat = next as Action & {
    readonly promptReferences?: unknown;
    readonly model?: unknown;
    readonly modelConfig?: unknown;
  };
  if (chat.promptReferences === undefined) delete merged.promptReferences;
  if (chat.model === undefined) delete merged.model;
  if (chat.modelConfig === undefined) delete merged.modelConfig;
  delete merged.thinking;
  return merged as Action;
}
