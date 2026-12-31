import { z } from 'zod';

export const loadedAccountSchema = z.string().min(1).max(64);

export const ACCOUNT_CHANGED_SERVER_CODE = 'account_changed';
