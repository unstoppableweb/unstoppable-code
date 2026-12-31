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
  inviteCode?: string;
  verificationDeliveryFailed?: boolean;
}

export const emailAuthRequestState = defineRequestState<EmailAuthRequestState>(
  () => ({}),
);
