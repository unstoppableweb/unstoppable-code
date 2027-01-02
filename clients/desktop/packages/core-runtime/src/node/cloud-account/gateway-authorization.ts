export type CloudAccountAuthorizationRefusal =
  | 'closed'
  | 'inactive'
  | 'unavailable'
  | 'signed-out'
  | 'session-expired'
  | 'stale-lease';

export class CloudAccountAuthorizationError extends Error {
  constructor(readonly reason: CloudAccountAuthorizationRefusal) {
    super('Cloud account authorization is unavailable.');
    this.name = 'CloudAccountAuthorizationError';
  }
}

export function applyCloudAccountHeader(headers: Headers, key: string): void {
  headers.delete('authorization');
  const value = key.trimEnd();
  if (!value || !/^[\x20-\x7e]+$/.test(value))
    throw new CloudAccountAuthorizationError('unavailable');
  headers.set('authorization', `Bearer ${value}`);
}

export interface CloudAccountHeaderAuthorization {
  readonly credentialVersion?: string;
  readonly dispatchTag?: unknown;
  apply(headers: Headers): void;
  release(): void;
}

export type CloudAccountGatewayCredential =
  | string
  | {
      readonly token: string;
      readonly credentialVersion?: string;
      readonly dispatchTag?: unknown;
    }
  | CloudAccountHeaderAuthorization
  | null;

export interface CloudAccountGatewayAuthorization {
  readonly authorization: CloudAccountHeaderAuthorization;
  readonly revalidateBeforeAttempt: boolean;
}

export async function resolveCloudAccountGatewayAuthorization(
  resolveToken: () => Promise<CloudAccountGatewayCredential>,
): Promise<CloudAccountGatewayAuthorization | null> {
  const credential = await resolveToken();
  if (!credential) return null;
  if (typeof credential !== 'string' && 'apply' in credential)
    return { authorization: credential, revalidateBeforeAttempt: true };
  let key: string | null =
    typeof credential === 'string' ? credential : credential.token;
  const credentialVersion =
    typeof credential === 'string' ? undefined : credential.credentialVersion;
  const dispatchTag =
    typeof credential === 'string' ? undefined : credential.dispatchTag;
  let applied: Headers | undefined;
  return {
    revalidateBeforeAttempt: false,
    authorization: {
      credentialVersion,
      dispatchTag,
      apply: (headers: Headers): void => {
        if (key === null) {
          applied?.delete('authorization');
          headers.delete('authorization');
          throw new CloudAccountAuthorizationError('stale-lease');
        }
        const credential = key;
        key = null;
        applyCloudAccountHeader(headers, credential);
        applied = headers;
      },
      release: (): void => {
        applied?.delete('authorization');
        applied = undefined;
        key = null;
      },
    },
  };
}
