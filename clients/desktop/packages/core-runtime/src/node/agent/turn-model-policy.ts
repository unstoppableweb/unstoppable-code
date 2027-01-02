import { isBotOwnerRefusalMessage } from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { CanopyOperationError } from '../../runtime/errors';
import type { OwnerHelperPorts } from './host-requests/helper-ports';
export const TURN_MODEL_POLICY_BLOCKED_MESSAGE =
  'This model is blocked by your organization policy.';
export type TurnModelPolicyDecision = 'allowed' | 'blocked';
export type TurnModelPolicyOwnerPorts = Pick<OwnerHelperPorts, 'policy'>;
type PolicyFn<R> = (
  modelId: string | null | undefined,
  workOwner?: WorkOwner | null,
  options?: {
    readonly workspaceId?: string;
    readonly signal?: AbortSignal | undefined;
  },
) => Promise<R>;
export type TurnModelPolicyCheck = PolicyFn<TurnModelPolicyDecision>;
export type TurnModelPolicyIsBlocked = PolicyFn<boolean>;
const unavailable = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The organization model policy check is unavailable.',
    retry: { kind: 'never' },
  });
export function createTurnModelPolicyCheck(
  ownerPorts?:
    | TurnModelPolicyOwnerPorts
    | (() => TurnModelPolicyOwnerPorts | undefined),
  config: { readonly deadlineMs?: number } = {},
): TurnModelPolicyCheck {
  const deadlineMs = config.deadlineMs ?? 35_000;
  return async (id, owner, opts): Promise<TurnModelPolicyDecision> => {
    const ports = typeof ownerPorts === 'function' ? ownerPorts() : ownerPorts;
    const model = typeof id === 'string' && id.length <= 256 ? id.trim() : '';
    const caller = opts?.signal;
    const badDeadline = !Number.isFinite(deadlineMs) || deadlineMs <= 0;
    if (caller?.aborted || !ports || !model || badDeadline) throw unavailable();
    const c = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = (): void => undefined;
    const stop = new Promise<never>((_r, reject) => {
      onAbort = (): void => {
        c.abort();
        reject(new Error('stopped'));
      };
      timer = setTimeout(onAbort, deadlineMs);
      timer.unref?.();
      caller?.addEventListener('abort', onAbort, { once: true });
    });
    stop.catch(() => undefined);
    try {
      const ws = opts?.workspaceId;
      const req = {
        model,
        ...(ws !== undefined && { workspaceId: ws }),
        ...(owner !== undefined && { workOwner: owner }),
      };
      const { policy } = ports;
      const p = Promise.resolve().then(() => policy.isBlocked(req, c.signal));
      p.catch(() => undefined);
      const blocked = await Promise.race([p, stop]);
      if (typeof blocked !== 'boolean') throw unavailable();
      return blocked ? 'blocked' : 'allowed';
    } catch (error) {
      if (error instanceof Error && isBotOwnerRefusalMessage(error.message))
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: error.message,
          retry: { kind: 'never' },
        });
      throw unavailable();
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener('abort', onAbort);
      c.abort();
    }
  };
}
export const toIsModelBlocked =
  (check: TurnModelPolicyCheck): TurnModelPolicyIsBlocked =>
  async (id, owner, opts): Promise<boolean> =>
    (await check(id, owner, opts)) === 'blocked';
