import type { CanopyCapabilities } from '@canopy/app-core';

export type WorkflowEditKind = 'pipeline' | 'automation';

export type WorkflowEditSection = 'definition' | 'trigger' | 'runs';

export const WORKFLOW_EDIT_SECTIONS: readonly WorkflowEditSection[] = [
  'definition',
  'trigger',
  'runs',
];

export const WORKFLOW_EDIT_SECTION_LABELS: Readonly<
  Record<WorkflowEditSection, string>
> = {
  definition: 'Definition',
  trigger: 'Trigger',
  runs: 'Runs',
};

export type WorkflowEditActionId =
  | 'save'
  | 'discard'
  | 'run'
  | 'share'
  | 'duplicate'
  | 'delete'
  | 'toggle';

export const WORKFLOW_EDIT_MENU_ACTIONS = [
  'toggle',
  'duplicate',
  'delete',
] as const satisfies readonly WorkflowEditActionId[];

export type WorkflowEditMenuActionId =
  (typeof WORKFLOW_EDIT_MENU_ACTIONS)[number];

export interface WorkflowEditActionState {
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly reason?: string;
}

export type WorkflowEditSaveState =
  | 'new'
  | 'read-only'
  | 'unsaved'
  | 'saving'
  | 'saved';

export const WORKFLOW_EDIT_SAVE_STATE_LABELS: Readonly<
  Record<WorkflowEditSaveState, string | null>
> = {
  new: 'New',
  'read-only': 'Read-only',
  unsaved: 'Unsaved changes',
  saving: 'Saving…',
  saved: null,
};

export interface WorkflowEditPlanInput {
  readonly kind: WorkflowEditKind;
  readonly readOnly: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly draft: boolean;
  readonly canSubmit: boolean;
  readonly userOwned: boolean;
  readonly shareable?: boolean;
  readonly runnable?: boolean;
  readonly deletable?: boolean;
  readonly capabilities: Pick<CanopyCapabilities, 'pipelines' | 'automations'>;
}

export interface WorkflowEditPlan {
  readonly primary: 'save' | 'duplicate';
  readonly saveState: WorkflowEditSaveState;
  readonly dirty: boolean;
  readonly actions: Readonly<
    Record<WorkflowEditActionId, WorkflowEditActionState>
  >;
}

export const WORKFLOW_EDIT_RUN_DIRTY_REASON = 'Save to run the latest changes';
export const WORKFLOW_EDIT_SHARE_DIRTY_REASON =
  'Save to share the latest changes';
export const WORKFLOW_EDIT_DUPLICATE_DIRTY_REASON =
  'Save to duplicate the latest changes';
export const WORKFLOW_EDIT_RUN_DRAFT_REASON = 'Save it first to run it';
export const WORKFLOW_EDIT_SHARE_DRAFT_REASON = 'Save it first to share it';

const HIDDEN: WorkflowEditActionState = { visible: false, disabled: true };

function savedVersionAction(
  input: WorkflowEditPlanInput,
  dirtyReason: string,
  draftReason?: string,
): WorkflowEditActionState {
  if (input.saving) return { visible: true, disabled: true };
  if (input.draft && draftReason !== undefined) {
    return { visible: true, disabled: true, reason: draftReason };
  }
  if (input.dirty) {
    return { visible: true, disabled: true, reason: dirtyReason };
  }
  return { visible: true, disabled: false };
}

function canRunKind(input: WorkflowEditPlanInput): boolean {
  return input.kind === 'pipeline'
    ? input.capabilities.pipelines === 'execute'
    : input.capabilities.automations === true;
}

function resolveSaveState(input: WorkflowEditPlanInput): WorkflowEditSaveState {
  if (input.readOnly) return 'read-only';
  if (input.saving) return 'saving';
  if (input.draft) return 'new';
  if (input.dirty) return 'unsaved';
  return 'saved';
}

export function resolveWorkflowEditPlan(
  input: WorkflowEditPlanInput,
): WorkflowEditPlan {
  const { kind, readOnly, draft } = input;

  const save: WorkflowEditActionState = readOnly
    ? HIDDEN
    : {
        visible: true,
        disabled: input.saving || !input.canSubmit || (!draft && !input.dirty),
      };
  const discard: WorkflowEditActionState = readOnly
    ? HIDDEN
    : { visible: true, disabled: input.saving || !input.dirty };

  const duplicateVisible = readOnly
    ? true
    : kind === 'pipeline' && !input.userOwned && !draft;
  const duplicate = duplicateVisible
    ? savedVersionAction(input, WORKFLOW_EDIT_DUPLICATE_DIRTY_REASON)
    : HIDDEN;

  const run =
    !readOnly && input.runnable !== false && canRunKind(input)
      ? savedVersionAction(
          input,
          WORKFLOW_EDIT_RUN_DIRTY_REASON,
          WORKFLOW_EDIT_RUN_DRAFT_REASON,
        )
      : HIDDEN;

  const share =
    (readOnly && kind === 'automation') || input.shareable === false
      ? HIDDEN
      : savedVersionAction(
          input,
          WORKFLOW_EDIT_SHARE_DIRTY_REASON,
          WORKFLOW_EDIT_SHARE_DRAFT_REASON,
        );

  const remove: WorkflowEditActionState =
    draft || readOnly || input.deletable === false
      ? HIDDEN
      : { visible: true, disabled: input.saving };

  const toggle: WorkflowEditActionState =
    readOnly || draft ? HIDDEN : { visible: true, disabled: input.saving };

  return {
    primary: readOnly ? 'duplicate' : 'save',
    saveState: resolveSaveState(input),
    dirty: !readOnly && input.dirty,
    actions: { save, discard, run, share, duplicate, delete: remove, toggle },
  };
}
