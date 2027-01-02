'use client';

import type { JSX } from 'react';
import {
  useOrchestratorName,
  useOrchestratorNameMask,
} from '../orchestrator/OrchestratorName';

export function OrchestratorNamedControl({
  children,
}: {
  readonly children: (name: string) => JSX.Element;
}): JSX.Element {
  const name = useOrchestratorName();
  const mask = useOrchestratorNameMask();
  const control = children(name);
  return mask === '' ? (
    control
  ) : (
    <span className={`contents ${mask}`}>{control}</span>
  );
}
