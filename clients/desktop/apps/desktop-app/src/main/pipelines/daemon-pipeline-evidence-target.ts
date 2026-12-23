import type { WorkerPipelineNativeRouteEvidence } from '@canopy/protocol/canopy-core';

/** What a start's target daemon understands of native route evidence. */
interface NativeRouteEvidenceTarget {
  /** Cloud account custody is provisioned there (CAN-6997): managed fields. */
  readonly provisioned: boolean;
  /** It serves revision 2 of `worker.pipeline.execution.start` (CAN-10602). */
  readonly gatewayRouteEvidence: boolean;
}

/**
 * The launch's route evidence as this target accepts it. An older daemon
 * gets the strict v1 shape and pauses the run as before: no managed fields
 * without custody, and no route `gateway` member below revision 2. A
 * revision-2 daemon keeps a gateway launch's `policyScope` either way, as the
 * scope its routes were judged under.
 */
export function nativeRouteEvidenceForTarget(
  evidence: WorkerPipelineNativeRouteEvidence,
  target: NativeRouteEvidenceTarget,
): WorkerPipelineNativeRouteEvidence {
  let sent = evidence;
  if (!target.provisioned) {
    const legacy = { ...sent };
    if (!(target.gatewayRouteEvidence && sent.gateway === 'required'))
      delete legacy.policyScope;
    delete legacy.expectedAccountIdentity;
    delete legacy.aiCreditsAttribution;
    sent = legacy;
  }
  if (!target.gatewayRouteEvidence)
    sent = {
      ...sent,
      routes: sent.routes.map((route) => {
        const { gateway: _gateway, ...v1 } = route;
        void _gateway;
        return v1;
      }),
    };
  return sent;
}
