/**
 * The one place main derives a fresh harness pin: a harness taken from the
 * model harness assignments for a chat, tab, queue row or launch that has no
 * saved, captured or explicit harness (CAN-10360). Callers short-circuit
 * those before they reach here. `check:fresh-harness-pins` keeps every other
 * assignment-derived harness in main on its reviewed exemption list.
 *
 * Kept free of `models/model-registry` so the chat send path doesn't load
 * the Ollama and runtime-availability modules.
 */
import {
  getExecutionHarnessForModel,
  type ChatModel,
  type ModelHarness,
} from '@canopy/desktop-shared/types';
import type { DaemonPipelineModelSelection } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { buildModelRegistrySnapshot } from '@canopy/execution-engine/node/pipelines/executor/model-registry-snapshot';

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
  | 'auto-route'
  | 'continuation-fork'
  | 'turn-override'
  | 'turn-routing';

interface FreshPinOptions {
  readonly intent: FreshPinIntent;
  /** A harness the caller already derived for `model` (an echo or a route). */
  readonly resolved?: ModelHarness;
}

/**
 * `model` is the model that will run: after alias, Agent and gateway
 * substitution.
 */
export function resolveFreshPinHarness(
  model: ChatModel,
  options: FreshPinOptions & { readonly resolved: ModelHarness },
): ModelHarness;
export function resolveFreshPinHarness(
  model: ChatModel,
  options: FreshPinOptions,
): ModelHarness | undefined;
export function resolveFreshPinHarness(
  model: ChatModel,
  options: FreshPinOptions,
): ModelHarness | undefined {
  return options.resolved ?? getExecutionHarnessForModel(model);
}

/** The assignment snapshot a pipeline launch or its admission carries. */
export function freshPinModelRegistrySnapshot(
  intent: 'pipeline-launch' | 'pipeline-admission',
): ReturnType<typeof buildModelRegistrySnapshot> {
  void intent;
  return buildModelRegistrySnapshot();
}

/**
 * A direct local user send's pre-save admission of a fresh pin, checked
 * beside the Ollama server check. Admits every send today.
 */
export function admitComposerFreshPin(send: {
  readonly model?: ChatModel;
}): void {
  void send;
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
