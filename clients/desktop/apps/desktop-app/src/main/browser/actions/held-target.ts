import type {
  BrowserActionErrorCode,
  BrowserAutomationCommand,
  BrowserJavaScriptDialog,
} from '@canopy/execution-engine/types/browser';
import type {
  ActionTargetRequest,
  ActionTargetResolution,
  ResolvedActionTarget,
} from '../frames/action-targets';
import type { ActionLaneContext } from './action-lane';

export interface ActionTargetHost {
  resolveActionTarget(
    request: ActionTargetRequest,
  ): Promise<ActionTargetResolution>;
  releaseActionTarget(target: ResolvedActionTarget): Promise<void>;
}

export class TargetResolutionError extends Error {
  constructor(
    readonly code: Extract<
      BrowserActionErrorCode,
      | 'target_stale'
      | 'target_not_found'
      | 'target_ambiguous'
      | 'frame_unavailable'
      | 'execution_failed'
    >,
    message: string,
  ) {
    super(message);
    this.name = 'TargetResolutionError';
  }
}

export class TargetDialogError extends Error {
  constructor(readonly dialog: BrowserJavaScriptDialog) {
    super('A JavaScript dialog opened while resolving the target.');
    this.name = 'TargetDialogError';
  }
}

export function actionTargetRequest(
  command: Exclude<BrowserAutomationCommand, { kind: 'inspect' | 'wait_for' }>,
): ActionTargetRequest | undefined {
  if (command.kind === 'drag') {
    return command.from.ref !== undefined
      ? { kind: 'ref', ref: command.from.ref }
      : {
          kind: 'locator',
          locator: command.from.locator,
          frame: command.from.frame,
        };
  }
  if (command.kind === 'scroll' && command.toText !== undefined)
    return { kind: 'text', text: command.toText, frame: command.frame };
  if (
    command.kind === 'scroll' &&
    command.direction !== undefined &&
    command.ref === undefined &&
    command.locator === undefined
  )
    return { kind: 'page' };
  if (command.ref !== undefined) return { kind: 'ref', ref: command.ref };
  if (command.locator !== undefined)
    return {
      kind: 'locator',
      locator: command.locator,
      ...(command.frame === undefined ? {} : { frame: command.frame }),
    };
  if (
    (command.kind === 'click' || command.kind === 'hover') &&
    command.x !== undefined &&
    command.y !== undefined
  )
    return { kind: 'point', x: command.x, y: command.y };
  if (command.kind === 'press' || command.kind === 'type')
    return { kind: 'focused' };
  return undefined;
}

function resolutionError(
  resolution: Exclude<ActionTargetResolution, { status: 'found' }>,
): TargetResolutionError {
  return new TargetResolutionError(
    resolution.status === 'invalid_locator'
      ? 'execution_failed'
      : resolution.status,
    resolution.message,
  );
}

export async function holdActionTarget(options: {
  host: ActionTargetHost;
  request: ActionTargetRequest;
  lane: ActionLaneContext;
  isDispatched: () => boolean;
  watchDialogs: (
    listener: (dialog: BrowserJavaScriptDialog) => void,
  ) => () => void;
}): Promise<ResolvedActionTarget> {
  const { host, lane } = options;
  let held: ResolvedActionTarget | undefined;
  let released = false;
  let abandoned = false;
  const release = async (): Promise<void> => {
    if (!held || released) return;
    released = true;
    const completion = host.releaseActionTarget(held);
    await (options.isDispatched() ? lane.trackCommand(completion) : completion);
  };
  lane.registerCleanup(async (): Promise<void> => {
    abandoned = true;
    await release();
  });
  const resolution = Promise.resolve().then(() =>
    host.resolveActionTarget(options.request),
  );
  void resolution.then(
    async (result): Promise<void> => {
      if (result.status !== 'found') return;
      held = result.target;
      if (lane.signal.aborted || abandoned)
        await release().catch(() => undefined);
    },
    (): void => {},
  );
  let unsubscribe = (): void => {};
  const dialogWhileResolving = new Promise<never>((_resolve, reject) => {
    unsubscribe = options.watchDialogs((dialog) =>
      reject(new TargetDialogError(dialog)),
    );
  });
  let result: ActionTargetResolution;
  try {
    result = await Promise.race([resolution, dialogWhileResolving]);
  } finally {
    unsubscribe();
  }
  lane.signal.throwIfAborted();
  if (result.status !== 'found') throw resolutionError(result);
  held = result.target;
  return result.target;
}

export function resolutionMessage(
  error: TargetResolutionError,
): string | undefined {
  if (error.code === 'target_ambiguous')
    return `${error.message} Use a current input reference or the frame field.`;
  if (error.code === 'frame_unavailable')
    return `${error.message} Refresh the input snapshot.`;
  if (error.code === 'execution_failed') return error.message;
  return undefined;
}
