import type { WorkerPipelineNativeRouteEvidence } from '@canopy/protocol/canopy-core';

interface NativeRouteEvidenceTarget {
  readonly provisioned: boolean;
  readonly gatewayRouteEvidence: boolean;
}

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
