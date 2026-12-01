import { Storage } from '@google-cloud/storage';
import { GoogleAuth, Impersonated } from 'google-auth-library';

export const GCP_SCOPES = ['https://www.googleapis.com/auth/cloud-platform'];

export interface LocalServiceAccountKey {
  private_key: string;
  client_email: string;
  project_id?: string;
}

export function parseLocalServiceAccountKey(
  raw: string,
): LocalServiceAccountKey | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('private_key' in parsed) ||
    !('client_email' in parsed) ||
    typeof parsed.private_key !== 'string' ||
    typeof parsed.client_email !== 'string'
  ) {
    return null;
  }
  return {
    private_key: parsed.private_key,
    client_email: parsed.client_email,
    ...('project_id' in parsed && typeof parsed.project_id === 'string'
      ? { project_id: parsed.project_id }
      : {}),
  };
}

let runtimeAuth: GoogleAuth | null = null;
let storageClient: Storage | null = null;

/**
 * `GoogleAuth` that impersonates the runtime GSA, used for every GCS call under
 * Workload Identity (object read/write and v4 URL signing).
 *
 * The web pod's Kubernetes SA is intentionally left unannotated so its
 * federated principal keeps the Secret Manager CSI grants. As a result the
 * pod's default credentials are that KSA principal, not the runtime GSA: the
 * metadata server reports the pool name (`<project>.svc.id.goog`) rather than
 * the GSA email — so v4 signing fails with `Invalid form of account ID` and the
 * GSA's bucket grants do not apply. Self-impersonating the runtime GSA fixes
 * both: the KSA principal (source) mints SignBlob / access tokens for the GSA
 * (target), authorized by the KSA principal's `serviceAccountTokenCreator`
 * grant on the GSA (see the canopy-web infra module), and signing then routes
 * through the GSA's real email.
 *
 * `GCS_RUNTIME_SERVICE_ACCOUNT` must be the runtime GSA email wherever
 * Workload Identity is used; it is unused when a local key is present.
 */
export function requireRuntimeServiceAccount(): string {
  const targetPrincipal = process.env.GCS_RUNTIME_SERVICE_ACCOUNT;
  if (!targetPrincipal) {
    throw new Error(
      'GCS_RUNTIME_SERVICE_ACCOUNT must be set to the runtime service account email so storage can impersonate it under Workload Identity.',
    );
  }
  return targetPrincipal;
}

/**
 * v9 auth used by @google-cloud/storage@7 and v4 URL signing. It must come from
 * Storage's own copy of the library; see docs/web-avatar-uploads-deployment.md.
 */
export async function getRuntimeAuth(): Promise<GoogleAuth> {
  if (runtimeAuth) return runtimeAuth;
  const sourceClient = await new GoogleAuth({ scopes: GCP_SCOPES }).getClient();
  const impersonated = new Impersonated({
    sourceClient,
    targetPrincipal: requireRuntimeServiceAccount(),
    targetScopes: GCP_SCOPES,
    lifetime: 3600,
  });
  runtimeAuth = new GoogleAuth({ authClient: impersonated });
  return runtimeAuth;
}

export async function getStorageClient(): Promise<Storage> {
  if (storageClient) return storageClient;
  const rawKey = process.env.LOCAL_GS_UPLOAD_KEY;
  const key = rawKey ? parseLocalServiceAccountKey(rawKey) : null;
  storageClient = key
    ? new Storage({
        projectId: key.project_id,
        credentials: {
          private_key: key.private_key,
          client_email: key.client_email,
        },
      })
    : new Storage({ authClient: await getRuntimeAuth() });
  return storageClient;
}
