import {
  DEFAULT_APP_ADVISOR_MODEL,
  type BillingLane,
} from '@canopy/protocol/preferences';
import type {
  DefaultModelLaneResolution,
  PersonalGatewayLane,
} from '@canopy/protocol/models';

/** Shared by actual Bot starts and the daemon's read-only Agent preview.
 * Only a start may provide a resolver that remembers the lane or repairs it.
 */
export async function decideBotStartModel(
  configured: string,
  facts: {
    readonly builtInProvider: string | undefined;
    readonly nativeAuth: boolean | undefined;
    readonly agent: boolean;
    readonly gatewayOnly: boolean;
    readonly organizationRoute: boolean;
    readonly hasPersonalGateway: () => boolean;
    readonly unbillable: () => boolean | Promise<boolean>;
    readonly resolve: () =>
      | DefaultModelLaneResolution
      | Promise<DefaultModelLaneResolution>;
    readonly allowed: (model: string) => boolean;
    readonly runnable: (lane: BillingLane, model: string) => boolean;
    readonly equivalent: (
      model: string,
      gateway: PersonalGatewayLane,
    ) => string | undefined;
  },
): Promise<string> {
  const explicit = configured !== DEFAULT_APP_ADVISOR_MODEL;
  const explicitUnbillable =
    explicit &&
    !facts.agent &&
    !facts.gatewayOnly &&
    !facts.organizationRoute &&
    (facts.builtInProvider === 'claude' || facts.builtInProvider === 'codex') &&
    facts.nativeAuth === false &&
    (await facts.unbillable());
  if (explicit && !explicitUnbillable && !facts.hasPersonalGateway())
    return configured;
  const resolution = await facts.resolve();
  if (resolution.outcome !== 'resolved') return configured;
  const personalGateway = resolution.personalGateway;
  const route =
    personalGateway &&
    facts.equivalent(configured, {
      models: personalGateway.models.filter(
        (model) => facts.allowed(model) && facts.runnable('ai-credits', model),
      ),
    });
  if (route) return route;
  if (explicit)
    return explicitUnbillable ? resolution.selection.model : configured;
  return personalGateway !== undefined ||
    !facts.runnable(resolution.lane, configured)
    ? resolution.selection.model
    : configured;
}
