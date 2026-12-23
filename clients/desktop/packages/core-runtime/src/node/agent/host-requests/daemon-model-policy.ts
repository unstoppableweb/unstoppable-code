import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';

import { untilCallAborted } from '../../../runtime/until-call-aborted';
import { isRecord } from '../../type-guards';
import type { ModelPolicyFactsPort } from './model-policy-facts';
import type {
  AgentHostRequestOf,
  AgentHostResultOf,
  AgentHostSelfCustodyHandler,
} from './self-custody-handlers';

/*
 * The daemon's own answer to `helper.policy.check` when it was started with
 * daemon custody (CAN-10760). Turn launch asks the same question through
 * `createTurnModelPolicyCheck`, so one handler serves helpers and turns.
 *
 * Ownership comes first, from the daemon's own workspace records:
 * - unknown ownership is refused;
 * - recorded Personal work is allowed: no organization's policy covers it;
 * - organization work needs a readable, signed-in, unexpired account that is
 *   a member, and a fresh policy row for that organization.
 * A missing, stale, unavailable or thrown fact is a refusal (`failure`),
 * never `blocked: false`.
 */

type PolicyRequest = AgentHostRequestOf<'helper.policy.check'>;

/** Who owns the work in a workspace, as the daemon's records say. */
export type RecordedWorkOwnership =
  | WorkOwner
  | {
      readonly kind: 'unknown';
      /** A record could not be read just now; the next look may know. */
      readonly unreadable?: true;
    };

export type WorkOwnershipReader = (
  workspaceId: string,
) => Promise<RecordedWorkOwnership>;

/**
 * How old a confirmed policy may be. The daemon refreshes its Cloud account
 * every 20 minutes, so this allows two missed refreshes.
 */
export const MODEL_POLICY_MAX_AGE_MS = 60 * 60_000;

export const DAEMON_MODEL_POLICY_REFUSALS = {
  owner: 'The daemon could not tell who owns this work.',
  facts: "The organization's model policy is not available.",
  deadline: 'The model policy could not be checked in time.',
} as const;

export interface DaemonModelPolicyOptions {
  readonly facts: ModelPolicyFactsPort;
  readonly ownership: WorkOwnershipReader;
  /**
   * The id a policy names the model by. `undefined`: an on-device model,
   * which no organization policy covers. Throws when the model has no such
   * id: organization work on it is then refused.
   */
  readonly governedModelId: (model: string) => string | undefined;
  /** Wall clock (epoch milliseconds). */
  readonly now?: () => number;
  /**
   * Told each refusal's own fixed text, unless its caller cancelled it; a
   * check that ran out of time is told once. Never a path, key, account or
   * model name.
   */
  readonly onRefused?: (message: string) => void;
}

const UNKNOWN: RecordedWorkOwnership = { kind: 'unknown' };

/**
 * The owner whose policy applies. The recorded owner wins over a Personal
 * claim. An organization claim is only ever added to Personal work, never
 * swapped for another organization's record. `null` is the caller saying the
 * owner is unknown.
 */
async function resolveOwner(
  request: PolicyRequest,
  ownership: WorkOwnershipReader,
): Promise<RecordedWorkOwnership> {
  if (request.workOwner === null) return UNKNOWN;
  const claim =
    request.workOwner?.kind === 'organization' ? request.workOwner : undefined;
  // Without a workspace there is no record, so a Personal claim proves nothing.
  if (request.workspaceId === undefined) return claim ?? UNKNOWN;
  const recorded = await ownership(request.workspaceId);
  if (!claim || recorded.kind === 'unknown') return recorded;
  if (recorded.kind === 'personal') return claim;
  return normalizeUuid(recorded.organizationId) ===
    normalizeUuid(claim.organizationId)
    ? recorded
    : UNKNOWN;
}

/** Whether the organization blocks the model; `null` when that is not known. */
async function readOrganizationBlock(
  options: DaemonModelPolicyOptions,
  organization: string,
  governedModelId: string | undefined,
  signal: AbortSignal,
): Promise<boolean | null> {
  const organizationId = normalizeUuid(organization);
  if (organizationId === null) return null;
  let changed = false;
  const unsubscribe = options.facts.onChange(() => {
    changed = true;
  });
  try {
    const read = await untilCallAborted(options.facts.read(signal), signal);
    if (changed || read.kind !== 'ok') return null;
    const { account, modelPolicy } = read.snapshot;
    if (
      account.read !== 'ok' ||
      account.storage.state !== 'secure' ||
      account.kind === 'none' ||
      account.kind === 'guest' ||
      account.accountId === null ||
      account.sessionExpired ||
      !account.organizations.some(
        (each) => normalizeUuid(each.organizationId) === organizationId,
      ) ||
      modelPolicy === null
    )
      return null;
    const age = (options.now ?? Date.now)() - modelPolicy.confirmedAtMs;
    // A confirmation from the future proves no age. NaN fails both.
    if (!(age >= 0 && age <= MODEL_POLICY_MAX_AGE_MS)) return null;
    const rows = modelPolicy.organizations.filter(
      (each) => normalizeUuid(each.organizationId) === organizationId,
    );
    if (rows.length === 0) return null;
    if (governedModelId === undefined) return false;
    return rows.some((row) =>
      row.policies.some(
        (policy) =>
          policy.blockedModelIds.includes(governedModelId) ||
          !policy.reviewedModelIds.includes(governedModelId),
      ),
    );
  } finally {
    unsubscribe();
  }
}

export function createDaemonModelPolicyHandler(
  options: DaemonModelPolicyOptions,
): AgentHostSelfCustodyHandler<'helper.policy.check'> {
  const refusal = (
    reason: keyof typeof DAEMON_MODEL_POLICY_REFUSALS,
  ): Extract<
    AgentHostResultOf<'helper.policy.check'>,
    { status: 'failure' }
  > => ({
    status: 'failure',
    message: DAEMON_MODEL_POLICY_REFUSALS[reason],
  });
  return async (request, signal) => {
    const refuse = (
      reason: keyof typeof DAEMON_MODEL_POLICY_REFUSALS,
    ): AgentHostResultOf<'helper.policy.check'> => {
      const cause: unknown = signal.reason;
      // Out of time, whatever was being read: the owner may be well known.
      const late =
        signal.aborted && isRecord(cause) && cause.name === 'TimeoutError';
      const answer = refusal(late ? 'deadline' : reason);
      if (!signal.aborted || late) {
        try {
          options.onRefused?.(answer.message);
        } catch {
          // The log never changes the answer.
        }
      }
      return answer;
    };
    const owner = await untilCallAborted(
      resolveOwner(request, options.ownership),
      signal,
    ).catch(() => UNKNOWN);
    if (owner.kind === 'unknown') return refuse('owner');
    try {
      if (owner.kind === 'personal')
        return { status: 'policy', blocked: false };
      const blocked = await readOrganizationBlock(
        options,
        owner.organizationId,
        options.governedModelId(request.model),
        signal,
      );
      return blocked === null ? refuse('facts') : { status: 'policy', blocked };
    } catch {
      return refuse('facts');
    }
  };
}
