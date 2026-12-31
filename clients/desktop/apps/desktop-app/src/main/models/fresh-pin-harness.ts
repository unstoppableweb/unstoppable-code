import {
  getExecutionHarnessForModel,
  getModelSource,
  isOllamaModel,
  resolveAgentModelDefinition,
  resolveModelAlias,
  type ChatModel,
  type ChatSendMessageRequest,
  type ModelHarness,
} from '@canopy/desktop-shared/types';
import type { DaemonPipelineModelSelection } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { buildModelRegistrySnapshot } from '@canopy/execution-engine/node/pipelines/executor/model-registry-snapshot';
import {
  hasReadModelHarnessAssignments,
  isModelHarnessAssignmentsPersistentlyUnread,
  isModelHarnessAssignmentsReadJoinable,
  joinModelHarnessAssignmentsRead,
  requestModelHarnessAssignmentsRead,
} from './model-harness-read-state';

export const MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND =
  "Couldn't check which harness this model runs on. Try again in a moment.";

export const MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR =
  "Couldn't check which harness this model runs on because the app's background service can't load your model harness settings. Restart the app and try again.";

export class ModelHarnessAssignmentsRefusedBeforeSaveError extends Error {
  constructor(persistent: boolean) {
    super(
      persistent
        ? MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR
        : MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
    );
    this.name = 'ModelHarnessAssignmentsRefusedBeforeSaveError';
  }
}

export function findModelHarnessAssignmentsRefusal(
  error: unknown,
): ModelHarnessAssignmentsRefusedBeforeSaveError | undefined {
  let current = error;
  for (let level = 0; level < 5; level++) {
    if (current instanceof ModelHarnessAssignmentsRefusedBeforeSaveError)
      return current;
    if (
      typeof current !== 'object' ||
      current === null ||
      !('cause' in current)
    )
      return undefined;
    current = current.cause;
  }
  return undefined;
}

type FreshPinIntent =
  | 'send'
  | 'trusted-send-backfill'
  | 'hook-launch'
  | 'hook-queue-model-change'
  | 'model-change'
  | 'builtin-gh-chat'
  | 'rebase-chat'
  | 'app-advisor'
  | 'workflow-advisor'
  | 'continuation-fork'
  | 'turn-override'
  | 'send-preparation'
  | 'auto-route'
  | 'turn-routing';

const LEAVE_UNPINNED_WHILE_UNREAD: ReadonlySet<FreshPinIntent> = new Set([
  'send-preparation',
  'auto-route',
]);

interface FreshPinOptions {
  readonly intent: FreshPinIntent;
  readonly resolved?: ModelHarness;
}

export function freshPinAwaitsAssignments(model: ChatModel): boolean {
  return !hasReadModelHarnessAssignments() && harnessIsAssigned(model);
}

function harnessIsAssigned(model: ChatModel): boolean {
  const source = getModelSource(model);
  if (source !== undefined)
    return source === 'ai-gateway' || source === 'ollama';
  const base = resolveAgentModelDefinition(model)?.baseModel ?? model;
  return isOllamaModel(resolveModelAlias(base));
}

function refuseFreshPin(): never {
  requestModelHarnessAssignmentsRead();
  throw new ModelHarnessAssignmentsRefusedBeforeSaveError(
    isModelHarnessAssignmentsPersistentlyUnread(),
  );
}

export function resolveFreshPinHarness(
  model: ChatModel,
  options: FreshPinOptions,
): ModelHarness | undefined {
  if (options.intent !== 'turn-routing' && freshPinAwaitsAssignments(model)) {
    if (LEAVE_UNPINNED_WHILE_UNREAD.has(options.intent)) {
      requestModelHarnessAssignmentsRead();
      return undefined;
    }
    refuseFreshPin();
  }
  return options.resolved ?? getExecutionHarnessForModel(model);
}

export function freshPinModelRegistrySnapshot(
  intent: 'pipeline-launch' | 'pipeline-admission',
): ReturnType<typeof buildModelRegistrySnapshot> {
  void intent;
  return buildModelRegistrySnapshot();
}

type ComposerSendTab =
  | {
      readonly model?: ChatModel;
      readonly executionHarness?: ModelHarness;
      readonly modelSelectionMode?: string;
    }
  | undefined;

export function withoutUnpinnedHarnessEcho(
  req: ChatSendMessageRequest,
  tab: ComposerSendTab,
): ChatSendMessageRequest {
  if (
    req.executionHarness === undefined ||
    tab?.executionHarness !== undefined ||
    req.executionHarnessChoice === true ||
    req.turnOverride?.executionHarness !== undefined
  )
    return req;
  const { executionHarness: _echo, ...unpinned } = req;
  void _echo;
  return unpinned;
}

export async function awaitAssignmentsForUnpinnedTurn(
  send: {
    readonly model?: ChatModel;
    readonly modelSelectionMode?: string;
    readonly executionHarnessChoice?: true;
    readonly turnOverride?: { readonly executionHarness?: ModelHarness };
  },
  readTab: () => Promise<ComposerSendTab>,
  stop: AbortSignal,
): Promise<{ readonly tab: ComposerSendTab } | undefined> {
  if (
    !isModelHarnessAssignmentsReadJoinable() ||
    send.executionHarnessChoice === true ||
    send.turnOverride?.executionHarness !== undefined
  )
    return undefined;
  const tab = await readTab();
  const model = send.model ?? tab?.model;
  const needsAssignments =
    tab?.executionHarness === undefined &&
    ((send.modelSelectionMode ?? tab?.modelSelectionMode) === 'auto' ||
      model === undefined ||
      harnessIsAssigned(model));
  if (!needsAssignments) return undefined;
  await joinModelHarnessAssignmentsRead(stop);
  if (stop.aborted) return { tab };
  return { tab: await readTab() };
}

export function admitPipelineLaunchFreshPins(
  selections: readonly DaemonPipelineModelSelection[],
): void {
  void selections;
}
