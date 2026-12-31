import { useState, useEffect } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

interface Eligibility {
  readonly organizationId: string;
  readonly create: boolean;
  readonly code: boolean;
}

function unavailable(error: unknown): false {
  reportClientAppError(error);
  return false;
}

// Never reuse eligibility from a different sidebar scope. Without a verified
// Code capability, an eligible member can still create a plain project.
export function useOrgProjectCreationEligibility(
  organizationId: string | null,
): {
  readonly pending: boolean;
  readonly orgCreateAvailable: boolean;
  readonly orgCodeAvailable: boolean;
} {
  const [result, setResult] = useState<Eligibility>();
  useEffect(() => {
    if (organizationId === null) {
      setResult(undefined);
      return;
    }
    let active = true;
    void Promise.all([
      window.api.chatProject
        .getOrgDefaultCoworkEligibility(organizationId)
        .then((value) => value === 'eligible', unavailable),
      window.api.orgProjects
        .getMemberCodeEligibility(organizationId)
        .then((value) => value === 'eligible', unavailable),
    ]).then(([create, code]) => {
      if (active) setResult({ organizationId, create, code });
    });
    return (): void => {
      active = false;
    };
  }, [organizationId]);
  const current =
    result?.organizationId === organizationId ? result : undefined;
  return {
    pending: organizationId !== null && current === undefined,
    orgCreateAvailable: current?.create === true,
    orgCodeAvailable: current?.create === true && current.code,
  };
}
