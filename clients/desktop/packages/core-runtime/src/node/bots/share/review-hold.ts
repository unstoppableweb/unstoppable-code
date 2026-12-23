/**
 * CAN-9833: a routine a shared Bot's Add wrote is held for review. The
 * sharer wrote its prompt, so nothing runs it until the person has looked at
 * it and turned it on in the app.
 *
 * - The routine is one record, written off with its hold and the Add's key
 *   in one write (`AutomationsService.createUnbound`).
 * - While held it stays a chat routine and never converts to a workflow
 *   (`convertsToOwnedChatPipeline`), so there is no second record to hold.
 * - Every chat run passes `refusesNativeChatDispatch`, which refuses it.
 * - Only the person's own editor turns it on; that write clears the hold
 *   (`AutomationsService.update`, through {@link reviewHoldUpdateRefusal}).
 * - CAN-10514: that turn-on names the record's stored revision (its
 *   `updatedAt`) as the screen that showed it read it, and is refused when
 *   the record changed since, so a prompt an Update rewrote after the
 *   person looked never runs unreviewed.
 *
 * - CAN-10697: a schedule of a workflow also names the checksum of the
 *   workflow text the screen showed, compared with the text stored now.
 *
 * CAN-9550: a held workflow routine, and the person's own schedule of a
 * workflow an Update rewrote, hold the workflow itself:
 * `reviewHeldWorkflowRefusal` (`workflow-schedules.ts`) decides it.
 */

/**
 * CAN-9910 BS-4: the narrow shapes these rules read, so this module needs no
 * `@canopy/desktop-shared`. Main's records and requests satisfy them.
 */
export interface ReviewHoldAction {
  readonly type: string;
  readonly pipelineId?: string;
  readonly pipelineSource?: string;
}

export interface ReviewHoldActivity {
  readonly reviewHold?: string;
  /** The stored revision: every write moves it strictly forward. */
  readonly updatedAt: string;
  readonly sharedBotImport?: object;
  readonly action: ReviewHoldAction;
}

export interface ReviewHoldUpdateRequest {
  readonly action?: ReviewHoldAction;
  readonly enabled?: boolean;
  /** CAN-10514: the `updatedAt` of the record the person reviewed. */
  readonly reviewedRevision?: string;
  /**
   * CAN-10697: the checksum (`pipelineDefinitionChecksum`) of the workflow
   * text the screen showed, for a schedule of a workflow.
   */
  readonly reviewedWorkflowText?: string;
}

/**
 * CAN-10697: the checksum of the workflow text stored now for `pipelineId`,
 * or null when none is stored. Read inside the same queued write.
 */
export type StoredWorkflowTextReader = (pipelineId: string) => string | null;

export const SHARED_BOT_REVIEW_HOLD = 'shared-bot';

/**
 * CAN-10492: a routine a built-in template brought at New Bot's Create. Held
 * exactly as a shared Bot's routine is; only its copy differs.
 */
export const BOT_TEMPLATE_REVIEW_HOLD = 'bot-template';

export type ReviewHoldKind =
  | typeof SHARED_BOT_REVIEW_HOLD
  | typeof BOT_TEMPLATE_REVIEW_HOLD;

/**
 * A stored hold as read: absent is not held. Any other value holds (fails
 * closed); one this version doesn't know reads as a shared Bot's.
 */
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

/** CAN-9550: the person's own schedule of a workflow a share brought. */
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

/** CAN-10514: a turn-on from a screen that didn't show the record. */
export const REVIEW_HOLD_REVIEW_FIRST_MESSAGE =
  'Open this routine and review it, then turn it on.';

/** CAN-10514: the record changed after the screen that turns it on read it. */
export const REVIEW_HOLD_CHANGED_MESSAGE =
  'This schedule changed. Review it again, then turn it on.';

/** CAN-9550: a workflow no one has turned a routine of on yet. */
export const REVIEW_HOLD_WORKFLOW_MESSAGE =
  'This workflow came with a shared Bot. Review it and turn its routine on first.';

/** An Add or Update stopped between the workflow and its routine. */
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

/**
 * The first block of the id of every workflow a shared Bot brought. The
 * store's own ids are random or hashed, so the id alone tells one apart.
 */
export const SHARED_BOT_WORKFLOW_ID_PREFIX = 'b07b07b0';

export function isSharedBotWorkflowId(pipelineId: string): boolean {
  return pipelineId.startsWith(`${SHARED_BOT_WORKFLOW_ID_PREFIX}-`);
}

/** Held: any stored hold, whatever its value, fails closed. */
export function isReviewHeld(
  activity: Pick<ReviewHoldActivity, 'reviewHold'>,
): boolean {
  return activity.reviewHold !== undefined;
}

function isTemplateHeld({
  reviewHold,
}: Pick<ReviewHoldActivity, 'reviewHold'>): boolean {
  return readReviewHold(reviewHold) === BOT_TEMPLATE_REVIEW_HOLD;
}

/** Whether a share brought this record itself, not only the workflow it runs. */
function cameWithSharedBot({
  sharedBotImport,
}: Pick<ReviewHoldActivity, 'sharedBotImport'>): boolean {
  return sharedBotImport !== undefined;
}

/** Why Run now is refused for a held `activity`. */
export function reviewHoldRunMessage(
  activity: Pick<ReviewHoldActivity, 'reviewHold' | 'sharedBotImport'>,
): string {
  if (isTemplateHeld(activity)) return TEMPLATE_HOLD_RUN_MESSAGE;
  return cameWithSharedBot(activity)
    ? REVIEW_HOLD_RUN_MESSAGE
    : REVIEW_HOLD_OWN_RUN_MESSAGE;
}

/**
 * Why an update of `activity` is refused while it is held: it would make it
 * anything but the chat routine or the workflow's schedule it is, or turn it
 * on from anyone but the person's own editor. CAN-9550: a workflow's schedule
 * turns on only in an update of nothing else, so a form opened before an
 * Update can't turn on text the person hasn't seen. Null when the update may
 * go ahead.
 */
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
          // One with no source runs this workflow; the form names it.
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
  // CAN-10514: the person's turn-on is of the revision they reviewed. Checked
  // against the stored record inside the queued write, before anything is
  // written; neither copy repeats the record or the request.
  if (request.enabled === true) {
    if (request.reviewedRevision === undefined)
      return REVIEW_HOLD_REVIEW_FIRST_MESSAGE;
    if (request.reviewedRevision !== activity.updatedAt)
      return REVIEW_HOLD_CHANGED_MESSAGE;
    // CAN-10697: an Update that rewrites only the workflow leaves an
    // already-off schedule's record as it was, so the workflow text is
    // compared too. A workflow no longer stored never matches.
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

/**
 * CAN-9529 S7b (rule U6): a shared Bot update's chat action over the stored
 * one. The prompt and model fields are the update's; every other field
 * (plugin picks, plan mode, sidebar group) stays as the person left it.
 */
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
