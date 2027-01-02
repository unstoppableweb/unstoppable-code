import type {
  AppAdvisorActionError,
  AppAdvisorJson,
} from '@canopy/desktop-shared/types';

export const PIPELINE_SAVE_COMMAND_EVENT = 'canopy:pipeline-save-active';

export const PIPELINE_SAVE_COMMAND_BOUND_MS = 20_000;

export type PipelineSaveCommandOutcome =
  | { readonly status: 'saved'; readonly changes: boolean }
  | {
      readonly status: 'partially_saved';
      readonly changes: boolean;
      readonly reason: string;
    }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'awaiting_confirmation' };

export type PipelineHostSaveResult =
  | { readonly ok: true; readonly changes?: boolean }
  | {
      readonly ok: false;
      readonly message?: string;
      readonly definitionSaved?: true;
    };

export class PipelineSaveCommandEvent extends Event {
  constructor(
    readonly requestId: string,
    private readonly onOutcome: (outcome: PipelineSaveCommandOutcome) => void,
  ) {
    super(PIPELINE_SAVE_COMMAND_EVENT, { cancelable: true });
  }

  report(outcome: PipelineSaveCommandOutcome): void {
    this.onOutcome(outcome);
  }
}

export interface PipelineSaveCommandResult {
  readonly ok: boolean;
  readonly result: AppAdvisorJson;
  readonly error?: AppAdvisorActionError;
}

const NO_SCHEDULE_EDITS = 'This save never writes schedule edits.';

const CHECK_THE_EDITOR =
  'Ask the person to check the open workflow for unsaved changes or a message above the editor, or read the UI state again before saying it saved.';

function resultFor(
  outcome: PipelineSaveCommandOutcome,
): PipelineSaveCommandResult {
  switch (outcome.status) {
    case 'saved':
      return {
        ok: true,
        result: {
          status: 'saved',
          changes: outcome.changes,
          message: outcome.changes
            ? `The editor saved the workflow with its changes. ${NO_SCHEDULE_EDITS}`
            : `The editor saved the workflow. It had nothing new to write, so nothing was written. ${NO_SCHEDULE_EDITS}`,
        },
      };
    case 'partially_saved':
      return {
        ok: false,
        result: {
          status: 'partially_saved',
          definition: 'saved',
          changes: outcome.changes,
          reason: outcome.reason,
        },
        error: {
          code: 'execution_failed',
          message: `The editor saved the workflow definition${outcome.changes ? ' with its changes' : ''}, but not which accounts its send steps use ("Send as"). It shows: ${outcome.reason} Do not save again to store the definition: it is stored. Tell the person what the editor shows so they can fix "Send as" and save.`,
          retryable: false,
        },
      };
    case 'refused':
      return {
        ok: false,
        result: { status: 'refused', reason: outcome.reason },
        error: {
          code: 'validation_failed',
          message: `The editor did not save the workflow. It shows: ${outcome.reason}`,
          retryable: false,
        },
      };
    case 'awaiting_confirmation':
      return {
        ok: false,
        result: { status: 'awaiting_confirmation' },
        error: {
          code: 'in_progress',
          message:
            'Not saved yet: the editor is asking the person to confirm this save. It saves only if they confirm, and you are not told their answer. Do not save again; ask the person, or read the UI state later.',
          retryable: false,
        },
      };
  }
}

export function requestOpenPipelineSave(
  requestId: string,
  boundMs: number = PIPELINE_SAVE_COMMAND_BOUND_MS,
): Promise<PipelineSaveCommandResult> {
  return new Promise((resolve) => {
    let settled = false;
    const bound: { timer?: ReturnType<typeof setTimeout> } = {};
    const settle = (result: PipelineSaveCommandResult): void => {
      if (settled) return;
      settled = true;
      if (bound.timer !== undefined) clearTimeout(bound.timer);
      resolve(result);
    };
    const command = new PipelineSaveCommandEvent(requestId, (outcome) => {
      settle(resultFor(outcome));
    });
    if (window.dispatchEvent(command)) {
      settle({
        ok: false,
        result: { status: 'no_open_workflow' },
        error: {
          code: 'not_found',
          message:
            'No workflow is open in the editor, so nothing was saved. Open the workflow first.',
          retryable: false,
        },
      });
      return;
    }
    if (settled) return;
    bound.timer = setTimeout(() => {
      settle({
        ok: false,
        result: { status: 'unknown' },
        error: {
          code: 'timeout',
          message: `The editor's save had not finished after ${boundMs / 1000} seconds, so whether the workflow was saved is not known. ${CHECK_THE_EDITOR}`,
          retryable: false,
        },
      });
    }, boundMs);
  });
}
