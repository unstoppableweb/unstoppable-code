import { realpath } from 'node:fs/promises';
import {
  runCheckInputSchema,
  type RunCheckPlan,
  type RunCheckRefusal,
} from '@canopy/desktop-shared/lib/bot-run-check-plan';
import { resolveRunCheckCheckout } from '../lib/run-check-checkout';
import {
  botModeRefusal,
  type BotChat,
  type BotModeGateDeps,
  type BotModeRefusal,
} from './bot-mode-gate';
import { resolveRunCheckPlan } from './run-check-reads';
import {
  runPlan,
  type RunCheckRunRefusal,
  type RunCheckSpawn,
  type RunCheckTarget,
} from './run-check-runner';

export type RunCheckResolution =
  | {
      readonly ok: true;
      readonly plan: RunCheckPlan;
      readonly target: RunCheckTarget;
    }
  | { readonly ok: false; readonly reason: RunCheckRefusal };

const realpathOrNull = (path: string): Promise<string | null> =>
  realpath(path).catch(() => null);

export async function resolveRunCheckCall(
  rawInput: unknown,
): Promise<RunCheckResolution> {
  const parsed = runCheckInputSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, reason: 'invalid_arguments' };
  const { projectId, worktreeId } = parsed.data;
  const checkout = await resolveRunCheckCheckout(parsed.data);
  const checkoutRealPath =
    checkout === null ? null : await realpathOrNull(checkout.checkoutPath);
  if (checkout === null || checkoutRealPath === null)
    return { ok: false, reason: 'not_a_package' };
  const result = await resolveRunCheckPlan({ rawInput, ...checkout });
  return result.ok
    ? {
        ok: true,
        plan: result.plan,
        target: { projectId, worktreeId, checkoutRealPath },
      }
    : result;
}

export function onceRunCheckPlan(
  resolve: () => Promise<RunCheckResolution>,
): () => Promise<RunCheckResolution> {
  let pending: Promise<RunCheckResolution> | undefined;
  return () =>
    (pending ??= resolve().catch((): RunCheckResolution => ({
      ok: false,
      reason: 'not_a_package',
    })));
}

const REFUSALS: Readonly<Record<RunCheckRefusal | RunCheckRunRefusal, string>> =
  {
    invalid_arguments:
      "RunCheck's arguments don't match its schema. Nothing ran.",
    not_a_package:
      "The project, worktree, repo or package directory isn't a package a check can run in. Nothing ran.",
    no_script: 'The package has no script with that name. Nothing ran.',
    no_template:
      "The package's package manager isn't supported; RunCheck runs pnpm and npm. Nothing ran.",
    no_binary:
      'No pnpm or npm was found on PATH outside checkouts and temp folders. Nothing ran.',
    platform_unavailable:
      "RunCheck isn't available on this platform. Nothing ran.",
    busy: 'Another check is running in this checkout. Nothing ran; retry after it finishes.',
    cancelled: 'The check was cancelled before it started. Nothing ran.',
    plan_changed:
      "The package's scripts or config changed after the check was planned. Nothing ran; call RunCheck again to plan it from the current files.",
    spawn_failed: "The check couldn't start. Nothing ran.",
  };

export const RUN_CHECK_UNAVAILABLE = 'RunCheck is not available in this chat.';

function refusal(reason: RunCheckRefusal | RunCheckRunRefusal): {
  text: string;
  isError: true;
} {
  return {
    text: JSON.stringify(
      {
        ok: false,
        error: {
          code: 'run_check_refused',
          reason,
          retryable: reason === 'busy',
          message: REFUSALS[reason],
        },
      },
      null,
      2,
    ),
    isError: true,
  };
}

export type RunCheckToolDeps = {
  readonly isEnabled: () => boolean;
  readonly resolveAgain: () => Promise<RunCheckResolution>;
  readonly gate?: BotModeGateDeps;
  readonly spawn?: RunCheckSpawn;
  readonly signal?: AbortSignal;
};

export async function runCheckTool(
  destination: BotChat,
  rawArgs: unknown,
  plan: () => Promise<RunCheckResolution>,
  deps: RunCheckToolDeps,
): Promise<{ text: string; isError?: boolean }> {
  if (!deps.isEnabled()) return { text: RUN_CHECK_UNAVAILABLE, isError: true };
  const resolved = await plan();
  if (!resolved.ok) return refusal(resolved.reason);
  const atSpawn: {
    checked: boolean;
    switchedOff: boolean;
    refusal: BotModeRefusal | null;
  } = { checked: false, switchedOff: false, refusal: null };
  const result = await runPlan(resolved.plan, resolved.target, {
    currentDigest: async () => {
      const first = !atSpawn.checked;
      atSpawn.checked = true;
      if (first && !deps.isEnabled()) {
        atSpawn.switchedOff = true;
        return null;
      }
      const fresh = await deps.resolveAgain();
      if (!fresh.ok) return null;
      if (first && fresh.plan.planDigest === resolved.plan.planDigest) {
        atSpawn.refusal = await botModeRefusal(
          destination,
          'run_check',
          rawArgs,
          deps.gate,
          { plan: () => Promise.resolve(fresh) },
        );
        if (atSpawn.refusal !== null) return null;
      }
      return fresh.plan.planDigest;
    },
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.spawn ? { spawn: deps.spawn } : {}),
  });
  if (result.ok) return { text: JSON.stringify(result, null, 2) };
  if (atSpawn.switchedOff)
    return { text: RUN_CHECK_UNAVAILABLE, isError: true };
  if (atSpawn.refusal !== null)
    return { text: JSON.stringify(atSpawn.refusal, null, 2), isError: true };
  return refusal(result.reason);
}
