/**
 * The one place main derives a fresh harness pin: a harness taken from the
 * model harness assignments for a chat, tab, queue row or launch that has no
 * saved, captured or explicit harness (CAN-10360). Callers short-circuit
 * those before they reach here. `check:fresh-harness-pins` keeps every other
 * assignment-derived harness in main on its reviewed exemption list.
 *
 * Main reads the assignments only through the daemon (CAN-4706, q-69).
 * Until a read succeeds, an AI Gateway or Ollama model's fresh pin is
 * refused at once, before anything is saved, and a read is requested. A
 * native Claude or Codex model never reads the assignments, so it pins
 * native (D1 = b).
 *
 * Kept free of `models/model-registry` so the chat send path doesn't load
 * the Ollama and runtime-availability modules.
 */
import {
  getExecutionHarnessForModel,
  getModelSource,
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

/** A fresh send refused while main hasn't read the assignments. */
export const MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND =
  "Couldn't check which harness this model runs on. Try again in a moment.";

/**
 * The same refusal while retrying won't help until the app restarts: the
 * background service is latched, too old, or answered an error.
 */
export const MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR =
  "Couldn't check which harness this model runs on because the app's background service can't load your model harness settings. Restart the app and try again.";

/** Refused before anything about the send was saved. */
export class ModelHarnessAssignmentsRefusedBeforeSaveError extends Error {
  /** `persistent`: retrying won't help until the app restarts. */
  constructor(persistent: boolean) {
    super(
      persistent
        ? MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR
        : MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
    );
    this.name = 'ModelHarnessAssignmentsRefusedBeforeSaveError';
  }
}

/** The refusal anywhere in an error's cause chain. */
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
  // While unread these leave the chat unpinned: a later site that would save
  // the send's pin refuses it, and an unpinned chat takes the saved
  // assignment after the read.
  | 'send-preparation'
  | 'auto-route'
  // A per-turn harness after the prompt was saved: never refused.
  | 'turn-routing';

const LEAVE_UNPINNED_WHILE_UNREAD: ReadonlySet<FreshPinIntent> = new Set([
  'send-preparation',
  'auto-route',
]);

interface FreshPinOptions {
  readonly intent: FreshPinIntent;
  /** A harness the caller already derived for `model` (an echo or a route). */
  readonly resolved?: ModelHarness;
}

/**
 * Whether `model`'s fresh pin waits on assignments main hasn't read: an AI
 * Gateway or Ollama model, or an Agent built on one.
 */
export function freshPinAwaitsAssignments(model: ChatModel): boolean {
  return !hasReadModelHarnessAssignments() && harnessIsAssigned(model);
}

function harnessIsAssigned(model: ChatModel): boolean {
  const source = getModelSource(model);
  return source === 'ai-gateway' || source === 'ollama';
}

/** Refuses a fresh pin while unread and requests a (rate-limited) read. */
function refuseFreshPin(): never {
  requestModelHarnessAssignmentsRead();
  throw new ModelHarnessAssignmentsRefusedBeforeSaveError(
    isModelHarnessAssignmentsPersistentlyUnread(),
  );
}

/**
 * `model` is the model that will run: after alias, Agent and gateway
 * substitution.
 */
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

/** The assignment snapshot a pipeline launch or its admission carries. */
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

/**
 * A harness a send echoes for a chat with no saved harness is the renderer's
 * guess from its own copy of the assignments, which can predate main's read
 * (CAN-10446). It pins nothing, so main routes the chat by the assignments
 * it holds instead of refusing the turn as a mismatch. An explicit choice and
 * a turn's own harness stay.
 */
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

/**
 * A person's send at the head of its queue dispatch (CAN-10446): while main
 * hasn't read the assignments, a turn that would take its harness from them
 * waits, bounded, for the first read. That is a send on Auto (its own or the
 * chat's), one with no model, or one on a gateway or Ollama model, to a chat
 * with no saved harness, and no harness of its own. It never refuses: a turn
 * still unread after the wait, or once the read fails for good, goes on as
 * before. `stop` ends the wait at once. Resolves the chat as read after the
 * wait when the turn needed the read, so the caller settles a Stop and judges
 * the send's echo only for a turn that waited.
 */
export async function awaitAssignmentsForUnpinnedTurn(
  send: {
    readonly model?: ChatModel;
    readonly modelSelectionMode?: string;
    readonly executionHarnessChoice?: true;
    readonly turnOverride?: { readonly executionHarness?: ModelHarness };
  },
  readTab: () => Promise<ComposerSendTab>,
  stop: AbortSignal,
  isStopped: () => boolean,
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
  // A Stop that landed before `stop` was registered shows only in `isStopped`.
  if (stop.aborted || isStopped()) return { tab };
  let onAbort: () => void = () => undefined;
  try {
    await new Promise<void>((resolve) => {
      onAbort = resolve;
      stop.addEventListener('abort', onAbort, { once: true });
      void joinModelHarnessAssignmentsRead().then(() => resolve());
    });
  } finally {
    stop.removeEventListener('abort', onAbort);
  }
  if (stop.aborted || isStopped()) return { tab };
  // The chat as it is now: it can gain a saved harness during the wait.
  return { tab: await readTab() };
}

/**
 * A daemon pipeline launch's admission of the model steps it pins from the
 * launch snapshot. Admits every launch today.
 */
export function admitPipelineLaunchFreshPins(
  selections: readonly DaemonPipelineModelSelection[],
): void {
  void selections;
}
