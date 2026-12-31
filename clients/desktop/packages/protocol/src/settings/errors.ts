export const SETTINGS_ERROR_CODES = [
  'unauthenticated',
  'expired',
  'forbidden',
  'not_found',
  'offline',
  'unsupported_server',
  'invalid_response',
  'uncertain',
  'failed',
] as const;

export type SettingsErrorCode = (typeof SETTINGS_ERROR_CODES)[number];

export function isSettingsErrorCode(
  value: unknown,
): value is SettingsErrorCode {
  return SETTINGS_ERROR_CODES.some((code) => code === value);
}

export interface SettingsErrorPayload {
  code: SettingsErrorCode;
  message?: string;
  status?: number;
  serverCode?: string;
}

export class SettingsOperationError extends Error {
  readonly code: SettingsErrorCode;
  readonly status: number | undefined;
  readonly serverCode: string | undefined;

  constructor(payload: SettingsErrorPayload) {
    super(payload.message ?? payload.code);
    this.name = 'SettingsOperationError';
    this.code = payload.code;
    this.status = payload.status;
    this.serverCode = payload.serverCode;
  }

  toPayload(): SettingsErrorPayload {
    return {
      code: this.code,
      ...(this.message !== this.code ? { message: this.message } : {}),
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.serverCode !== undefined ? { serverCode: this.serverCode } : {}),
    };
  }
}

export function settingsErrorCodeForStatus(
  status: number,
  options: {
    write: boolean;
    sessionReady?: boolean;
    rejectedCredentialOn401?: boolean;
  },
): SettingsErrorCode {
  if (status === 401) {
    if (options.rejectedCredentialOn401 === true) return 'failed';
    return options.sessionReady ? 'expired' : 'unauthenticated';
  }
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status >= 500) return options.write ? 'uncertain' : 'failed';
  return 'failed';
}
