import { createAuthClient } from 'better-auth/react';
import {
  anonymousClient,
  emailOTPClient,
  twoFactorClient,
} from 'better-auth/client/plugins';
import { TWO_FACTOR_PAGE } from '@/lib/account-api-contracts';
import { backendApiBase } from '@/lib/backend-api/base';
import { LOCAL_BACKEND_API_BASE } from '@/lib/backend-api/config';

const backendBase = backendApiBase();
const authBaseURL =
  backendBase === LOCAL_BACKEND_API_BASE ? undefined : `${backendBase}/auth`;

export const authClient = createAuthClient({
  ...(authBaseURL ? { baseURL: authBaseURL } : {}),
  plugins: [
    twoFactorClient({
      twoFactorPage: TWO_FACTOR_PAGE,
    }),
    anonymousClient(),
    emailOTPClient(),
  ],
});
