import { useEffect, useState } from 'react';
import type {
  PipelineLookupRequest,
  PipelinePackageReadiness as PipelinePackageReadinessData,
} from '@canopy/execution-engine/types/pipeline';
import type { PipelinePackageRef } from '@canopy/protocol/pipelines';
import { isPipelinePackageRunBlocked } from '@canopy/desktop-shared/pipelines/package-readiness';

export { isPipelinePackageRunBlocked };

export type CapabilityPackageReadinessOwner =
  | { kind: 'pipeline'; pipeline: PipelineLookupRequest }
  | {
      kind: 'automation';
      remoteId: string;
      packageRef: PipelinePackageRef;
      source?: 'shared' | 'public' | 'curated';
      publicShare?: boolean;
    };

export function useCapabilityPackageReadiness(
  owner: CapabilityPackageReadinessOwner | null,
): { readiness: PipelinePackageReadinessData | null; loading: boolean } {
  const [readiness, setReadiness] =
    useState<PipelinePackageReadinessData | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!owner) {
      setReadiness(null);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    let operation: Promise<PipelinePackageReadinessData | null>;
    if (owner.kind === 'pipeline') {
      const getPackageReadiness = window.pipelines.getPackageReadiness?.bind(
        window.pipelines,
      );
      if (!getPackageReadiness) {
        setReadiness(null);
        setLoading(false);
        return undefined;
      }
      operation = getPackageReadiness({ pipeline: owner.pipeline }).then(
        (result) => (result.success && result.data ? result.data : null),
      );
    } else {
      const getPackageReadiness =
        window.api.automations.getCapabilityPackageReadiness?.bind(
          window.api.automations,
        );
      if (!getPackageReadiness) {
        setReadiness({ status: 'invalid', requirements: [] });
        setLoading(false);
        return undefined;
      }
      operation = getPackageReadiness({
        remoteId: owner.remoteId,
        packageRef: owner.packageRef,
        ...(owner.source !== undefined ? { source: owner.source } : {}),
        ...(owner.publicShare ? { publicShare: true } : {}),
      });
    }
    void operation
      .then((result) => {
        if (cancelled) return;
        setReadiness(result);
      })
      .catch(() => {
        if (!cancelled) {
          setReadiness(
            owner.kind === 'automation'
              ? { status: 'invalid', requirements: [] }
              : null,
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [owner]);

  return { readiness, loading };
}
