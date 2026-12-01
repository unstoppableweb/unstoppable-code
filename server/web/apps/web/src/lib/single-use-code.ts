import { randomBytes } from 'node:crypto';

/**
 * Shared low-level mechanic for the one-time-code auth flows (desktop OAuth,
 * mobile OAuth, guest link, and the auth-link "magic link"). This module owns
 * ONLY the model-independent code generation; the atomic single-use consume
 * stays inline per flow because each Prisma model delegate has a distinct
 * `updateMany` where-type (a generic wrapper would need a banned `as`/`any`),
 * and hashing stays on the existing `hashApiKey` in `api-keys.ts` that every
 * flow already shares.
 *
 * NOTE: this is deliberately NOT `csk_`-prefixed. The `csk_` prefix belongs to
 * real, long-lived API keys minted via `generateApiKey()`; single-use codes are
 * short-TTL, hashed-at-rest, and never presented as a bearer credential, so they
 * use the bare base64url form the desktop/mobile OAuth flows already generate.
 */
export function generateSingleUseCode(): string {
  return randomBytes(32).toString('base64url');
}
