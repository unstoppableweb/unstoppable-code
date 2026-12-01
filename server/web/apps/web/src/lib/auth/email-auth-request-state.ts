import { defineRequestState } from '@better-auth/core/context';

export interface EmailAuthRequestState {
  guestId?: number;
  userId?: number;
  passwordHash?: string;
  email?: string;
  admissions?: { key: string; reservation: Date }[];
  challenge?: string;
  factorResponseCookies?: string[];
  passwordChangeResponseCookies?: string[];
  /** `/sign-up/email` body `inviteCode`, taken off the body by the before-hook. */
  inviteCode?: string;
  /**
   * Set by a verification or existing-account send that a synchronous
   * transport refused; the sign-up and sign-in after-hooks answer 503
   * `EMAIL_DELIVERY_UNAVAILABLE` (see `email-otp-delivery.ts`).
   */
  verificationDeliveryFailed?: boolean;
}

export const emailAuthRequestState = defineRequestState<EmailAuthRequestState>(
  () => ({}),
);
