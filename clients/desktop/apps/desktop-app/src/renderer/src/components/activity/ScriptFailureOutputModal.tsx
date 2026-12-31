import type { JSX } from 'react';
import { ScriptOutputModal } from '@canopy/ui-app';
import {
  closeScriptFailureOutput,
  useScriptFailureOutputStore,
} from '@/stores/scriptFailureOutputStore';

export function ScriptFailureOutputModal(): JSX.Element | null {
  const run = useScriptFailureOutputStore((state) => state.run);
  if (run === null) return null;
  return <ScriptOutputModal run={run} onClose={closeScriptFailureOutput} />;
}
