import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
import { jsonError } from '@/lib/session-user';
import {
  DesktopPluginError,
  missingDesktopPluginBlobs,
  parseDesktopPluginUpload,
  publishDesktopPlugin,
  removeDesktopPlugin,
} from './desktop-plugins';
import { resolveV1MarketplaceUser } from './route-handlers';

/** A 64 MiB plugin in base64 with its JSON framing; reading stops past it. */
const MAX_UPLOAD_REQUEST_BYTES = 96 * 1024 * 1024;
const MAX_HASHES = 4096;
/** 4096 quoted sha256 hashes with their JSON framing. */
const MAX_HASHES_REQUEST_BYTES = 512 * 1024;

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads a JSON object body of at most `maxBytes`, counted as it streams, so a
 * chunked or understated request is refused without being buffered whole.
 */
async function readJsonObject(
  request: Request,
  maxBytes: number,
  tooLarge: string,
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  let raw: string;
  try {
    raw = await readBoundedRequestText(request, maxBytes);
  } catch (error) {
    return {
      ok: false,
      response:
        error instanceof RequestBodyTooLargeError
          ? jsonError(413, tooLarge)
          : jsonError(400, 'invalid JSON body'),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: jsonError(400, 'invalid JSON body') };
  }
  return isJsonObject(parsed)
    ? { ok: true, body: parsed }
    : { ok: false, response: jsonError(400, 'invalid JSON body') };
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function errorResponse(error: unknown): Response {
  if (!(error instanceof DesktopPluginError)) throw error;
  return error.missing === undefined && error.code === undefined
    ? jsonError(error.status, error.message)
    : Response.json(
        {
          error: error.message,
          ...(error.code === undefined ? {} : { code: error.code }),
          ...(error.missing === undefined ? {} : { missing: error.missing }),
        },
        { status: error.status },
      );
}

/** POST `{ hashes }`: which of these blobs the cloud does not hold. */
export async function missingBlobsResponse(
  request: Request,
): Promise<Response> {
  const user = await resolveV1MarketplaceUser(request);
  if (user instanceof Response) return user;
  if (user.apiKeySource !== 'OAUTH_DESKTOP')
    return jsonError(403, 'Only a signed-in desktop can upload its plugins.');
  const parsed = await readJsonObject(
    request,
    MAX_HASHES_REQUEST_BYTES,
    'Ask about fewer files at once.',
  );
  if (!parsed.ok) return parsed.response;
  const { hashes } = parsed.body;
  if (!isStringList(hashes) || hashes.length > MAX_HASHES)
    return jsonError(400, 'hashes must be a list of sha256 hashes');
  return Response.json({
    missing: await missingDesktopPluginBlobs(user, hashes),
  });
}

/** POST `{ pluginKey, files }`: adds or replaces one uploaded plugin. */
export async function publishResponse(request: Request): Promise<Response> {
  const user = await resolveV1MarketplaceUser(request);
  if (user instanceof Response) return user;
  // Only a desktop key may upload, so nothing else gets a body read.
  if (user.apiKeySource !== 'OAUTH_DESKTOP')
    return jsonError(403, 'Only a signed-in desktop can upload its plugins.');
  const parsed = await readJsonObject(
    request,
    MAX_UPLOAD_REQUEST_BYTES,
    'The plugin is too large to upload.',
  );
  if (!parsed.ok) return parsed.response;
  try {
    const result = await publishDesktopPlugin(
      user,
      parseDesktopPluginUpload(parsed.body),
    );
    return Response.json(result, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** DELETE: removes one uploaded plugin and the files only it used. */
export async function removeResponse(
  request: Request,
  pluginKey: string,
): Promise<Response> {
  const user = await resolveV1MarketplaceUser(request);
  if (user instanceof Response) return user;
  try {
    await removeDesktopPlugin(user, pluginKey);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
