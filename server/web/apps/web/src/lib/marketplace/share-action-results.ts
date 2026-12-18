/**
 * What a Marketplace uninstall server action answers: whether a saved copy was
 * removed, or that the viewer's two-factor proof is pending and nothing was
 * touched (CAN-10454), so the client reloads into the verify step.
 */
export type UninstallShareActionResult =
  | boolean
  | { readonly twoFactorRequired: true };

/** The pending two-factor answer of a Marketplace server action. */
export const TWO_FACTOR_REQUIRED_RESULT = {
  twoFactorRequired: true,
} as const;
