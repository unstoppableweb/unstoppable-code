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

export function requireRuntimeServiceAccount(): string {
  const targetPrincipal = process.env.GCS_RUNTIME_SERVICE_ACCOUNT;
  if (!targetPrincipal) {
    throw new Error(
      'GCS_RUNTIME_SERVICE_ACCOUNT must be set to the runtime service account email so storage can impersonate it under Workload Identity.',
    );
  }
  return targetPrincipal;
}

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
