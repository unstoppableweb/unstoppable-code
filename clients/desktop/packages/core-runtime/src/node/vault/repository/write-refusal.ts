import { zeroBytes } from './zero-bytes';

export interface VaultWriteRefusal<Step extends string> {
  readonly step: Step;
}

export interface VaultClosure {
  reopen(): void;
}

interface VaultRefusalEffects {
  readonly closure: VaultClosure | null;
  readonly material: Uint8Array | null;
}

export function refuseVaultWrite<Step extends string, T>(
  observer: ((refusal: VaultWriteRefusal<Step>) => void) | undefined,
  step: Step,
  effects: VaultRefusalEffects,
  result: T | TypeError,
): Promise<T> {
  effects.closure?.reopen();
  if (effects.material) zeroBytes(effects.material);
  try {
    observer?.(Object.freeze({ step }));
  } catch {}
  return result instanceof TypeError
    ? Promise.reject(result)
    : Promise.resolve(result);
}
