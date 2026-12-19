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
  // Validate before Headers.set: its TypeError can quote the credential.
  if (!value || !/^[\x20-\x7e]+$/.test(value))
    throw new CloudAccountAuthorizationError('unavailable');
  headers.set('authorization', `Bearer ${value}`);
}

export interface CloudAccountHeaderAuthorization {
  readonly credentialVersion?: string;
  /**
   * Opaque per-request value the host attached to this credential; handed
   * back to the route's dispatch gate so it can tell whether the credential
   * this request holds was retired after it loaded.
   */
  readonly dispatchTag?: unknown;
  apply(headers: Headers): void;
  release(): void;
}

/** Compatibility input from Electron and third-party gateway hosts. */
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
  /** Custody leases must be reacquired after body collection and retry waits. */
  readonly revalidateBeforeAttempt: boolean;
}

/** Normalize legacy credentials here so the shared proxy never holds a key. */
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
