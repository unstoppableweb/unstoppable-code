import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
  requestCanopyCloudJson,
} from './client';

const MARKETPLACES_PATH = '/api/v1/plugin-marketplaces';
const DESKTOP_PLUGIN_UPLOAD_TIMEOUT_MS = 5 * 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const invalid = (): CanopyCloudClientError =>
  new CanopyCloudClientError(
    'invalid-response',
    'Invalid plugin marketplace response.',
  );

export interface DesktopPluginUploadFile {
  path: string;
  sha256: string;
  content?: string;
}

export interface DesktopPluginUpload {
  pluginKey: string;
  source: { id: string; label: string };
  files: readonly DesktopPluginUploadFile[];
}

export async function missingDesktopPluginBlobs(
  hashes: readonly string[],
  credentialContext: CanopyCloudCredentialContext,
): Promise<string[]> {
  const payload = await requestCanopyCloudJson<unknown>(
    `${MARKETPLACES_PATH}/desktop/blobs/missing`,
    {
      method: 'POST',
      body: JSON.stringify({ hashes }),
      credentialContext,
    },
  );
  const missing = isRecord(payload) ? payload.missing : undefined;
  if (!isStringList(missing)) throw invalid();
  return missing;
}

export async function uploadDesktopPlugin(
  upload: DesktopPluginUpload,
  credentialContext: CanopyCloudCredentialContext,
): Promise<{
  marketplaceId: string;
  pluginKey: string;
  contentHash: string | null;
}> {
  const payload = await requestCanopyCloudJson<unknown>(
    `${MARKETPLACES_PATH}/desktop/plugins`,
    {
      method: 'POST',
      body: JSON.stringify(upload),
      credentialContext,
      timeoutMs: DESKTOP_PLUGIN_UPLOAD_TIMEOUT_MS,
    },
  );
  if (!isRecord(payload)) throw invalid();
  const { marketplaceId, pluginKey, contentHash } = payload;
  if (
    typeof marketplaceId !== 'string' ||
    typeof pluginKey !== 'string' ||
    (contentHash !== null && typeof contentHash !== 'string')
  )
    throw invalid();
  return { marketplaceId, pluginKey, contentHash };
}
