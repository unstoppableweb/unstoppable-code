export type UninstallShareActionResult =
  | boolean
  | { readonly twoFactorRequired: true };

export const TWO_FACTOR_REQUIRED_RESULT = {
  twoFactorRequired: true,
} as const;
