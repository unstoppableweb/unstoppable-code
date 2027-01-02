import { useEffect, useRef } from 'react';
import type { CodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import type { CodexSpeedControl } from './useCodexSpeedControl';

export function useCodexSpeedDowngrade({
  enabled,
  speed,
  control,
  apply,
}: {
  enabled: boolean;
  speed: CodexSpeed;
  control: Pick<CodexSpeedControl, 'downgrade'>;
  apply: (next: CodexSpeed) => void;
}): CodexSpeed {
  const target = enabled ? control.downgrade(speed) : null;
  const applyRef = useRef(apply);
  applyRef.current = apply;
  useEffect(() => {
    if (target !== null) applyRef.current(target);
  }, [target]);
  return target ?? speed;
}
