import type {
  BrowserActionError,
  BrowserActionReceipt,
  BrowserActionTargetState,
  BrowserInputMode,
  BrowserJavaScriptDialog,
} from '@canopy/execution-engine/types/browser';
import type { ResolvedActionTarget } from '../frames/action-targets';
import type { ActionLaneContext } from './action-lane';
import type { BrowserCdpSend } from './actionability';
import type {
  ClickDispatchResult,
  FocusDispatchResult,
  InputAttribution,
} from './input-dispatch';

export interface FormActionOptions {
  send: BrowserCdpSend;
  cleanupSend?: BrowserCdpSend;
  lane: ActionLaneContext;
  target: ResolvedActionTarget;
  secret: boolean;
  refreshSecret?: () => Promise<boolean>;
  classifyInputTarget?: (target: ResolvedActionTarget) => Promise<boolean>;
  markSecret?: () => void;
  onEditor?: () => void;
  pickMode?: boolean;
  timeoutMs?: number;
  beforeInput?: (event: InputAttribution) => void;
  click(
    target: { objectId: string; backendNodeId: number },
    clickCount?: number,
  ): Promise<ClickDispatchResult>;
  focus(target?: {
    objectId: string;
    backendNodeId: number;
  }): Promise<FocusDispatchResult>;
  getPendingDialog?: () => BrowserJavaScriptDialog | undefined;
}

export interface FormActionResult {
  inputMode?: BrowserInputMode;
  warnings?: string[];
  readback?: BrowserActionReceipt['readback'];
  target?: Partial<BrowserActionTargetState>;
  editor?: boolean;
  recordingTarget?: ResolvedActionTarget;
  completed?: boolean;
  dialog?: BrowserJavaScriptDialog;
  settleMs?: number;
}

export class FormActionError extends Error {
  constructor(readonly error: BrowserActionError) {
    super(error.message);
    this.name = 'FormActionError';
  }
}

export function mergeFormActionTargetState(
  described: BrowserActionTargetState,
  observed?: Partial<BrowserActionTargetState>,
): BrowserActionTargetState {
  const target = { ...observed, ...described };
  if (target.valueRedacted || target.optionsRedacted) {
    delete target.value;
    delete target.validationMessage;
  }
  if (target.optionsRedacted) {
    delete target.options;
    delete target.selectedOptions;
    delete target.name;
  }
  return target;
}
