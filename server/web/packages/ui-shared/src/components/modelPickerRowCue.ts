import type { ModelLibraryAccess } from '@canopy/protocol/models';

export const MODEL_PICKER_ROW_CUE_COPY = {
  needsProviderSignIn: 'Connect',
  needsProviderSignInHint: (provider: string): string =>
    `Connect ${provider} to use this model.`,
  needsBillingSourceHint: (provider: string): string =>
    `Connect ${provider} or choose another provider to use this model.`,
} as const;

export type ModelPickerRowFact = 'yes' | 'no' | 'unknown';

export interface ModelPickerRowCueInput {
  readonly rowKind: 'model' | 'agent' | 'auto';
  readonly viewerAccess: ModelLibraryAccess | undefined;
  readonly hardDisabled: boolean;
  readonly libraryLocked: boolean;
  readonly usableNow: ModelPickerRowFact;
  readonly creditsRoute: ModelPickerRowFact;
  readonly creditsSufficient: ModelPickerRowFact;
  readonly providerSignInLabel?: string;
}

export type ModelPickerRowCue =
  | { readonly kind: 'available' }
  | { readonly kind: 'needs-provider-sign-in'; readonly providerLabel: string };

export function resolveModelPickerRowCue(
  input: ModelPickerRowCueInput,
): ModelPickerRowCue | undefined {
  if (input.rowKind !== 'model') return undefined;
  if (input.hardDisabled || input.libraryLocked) return undefined;
  if (input.viewerAccess === undefined || input.viewerAccess === 'unlocked')
    return undefined;
  if (input.usableNow === 'yes') return { kind: 'available' };
  if (
    input.usableNow === 'no' &&
    input.creditsRoute === 'no' &&
    input.providerSignInLabel !== undefined
  )
    return {
      kind: 'needs-provider-sign-in',
      providerLabel: input.providerSignInLabel,
    };
  return undefined;
}
