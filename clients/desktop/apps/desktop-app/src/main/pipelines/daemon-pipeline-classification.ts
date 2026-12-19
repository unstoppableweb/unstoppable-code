import type {
  DaemonPipelineClassification,
  DaemonPipelineClassifierContext,
  DaemonPipelineModelSelection,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { getDesktopNodeRuntime } from '../lib/node-runtime';

type DaemonPipelineClassifierRuntime =
  DaemonPipelineClassifierContext['runtime'];

export type DesktopNodeRuntime = Awaited<
  ReturnType<typeof getDesktopNodeRuntime>
>;

/**
 * The first walk's answer, or the one TSX retry: `lookup` is the desktop
 * runtime lookup itself, and `complete` walks the whole pipeline again with
 * it. The caller awaits `lookup` once and calls `complete` in the same
 * continuation, so nothing yields between the second walk and what follows.
 */
export type DaemonPipelineFirstWalk =
  | { readonly classification: DaemonPipelineClassification }
  | {
      readonly lookup: Promise<DesktopNodeRuntime>;
      readonly complete: (
        desktopNodeRuntime: DesktopNodeRuntime,
      ) => DaemonPipelineClassification;
    };

/**
 * Classifies a launch for the daemon, resolving the desktop's own Node/TSX
 * runtime only when the first walk refuses it for `tsx_runtime`. The retry
 * reads `runtime()` again when it walks, so `classify` must reset anything its
 * walk reports. A runtime that can't be resolved rejects `lookup`, as
 * `getDesktopNodeRuntime` does.
 */
export function classifyWithDesktopNodeRuntime(
  runtime: () => DaemonPipelineClassifierRuntime,
  classify: (
    runtime: DaemonPipelineClassifierRuntime,
  ) => DaemonPipelineClassification,
): DaemonPipelineFirstWalk {
  const classification = classify(runtime());
  if (classification.eligible || classification.reason !== 'tsx_runtime')
    return { classification };
  return {
    // Classification stays synchronous; validate the lazy host payload before retrying.
    lookup: getDesktopNodeRuntime(),
    complete: (desktopNodeRuntime) =>
      classify({ ...runtime(), ...desktopNodeRuntime }),
  };
}

/**
 * Only these actions use the terminal worker. A mutable Agent alias can
 * change harness when it runs, even when it resolved to Codex at launch.
 */
export function needsClaudeWorkerFallback(
  selection: DaemonPipelineModelSelection,
  agentAliases?: ReadonlySet<string>,
): boolean {
  return (
    (selection.action === 'agent-prompt' ||
      selection.action === 'agent-resume') &&
    (selection.harness === 'claude' ||
      (selection.aliasId !== undefined &&
        agentAliases?.has(selection.aliasId) === true))
  );
}
