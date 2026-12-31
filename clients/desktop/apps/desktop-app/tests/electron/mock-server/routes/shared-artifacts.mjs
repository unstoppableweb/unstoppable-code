import { randomUUID } from 'node:crypto';
import { keyFromBearer } from '../control-plane.mjs';

/**
 * The hosted shared artifact service, as far as desktop publishing and the
 * Artifacts gallery need it (CAN-8231): `core.sharedArtifact.stage`,
 * `stagePoster` (CAN-8238), `commit`, `get` and `list` on the operations
 * route, the upload `PUT`s
 * (content and poster) and the poster `GET`. State is per Bearer key, in
 * memory, with no authorization beyond the key: real authorization is the
 * web golden's. `GET /__mock/shared-artifacts/state` answers a key's
 * counters, artifacts and posters, and `POST /__mock/shared-artifacts/reset`
 * clears it. `POST /__mock/shared-artifacts/options` sets a key's
 * `failPosterUploads` (the next n poster PUTs answer 503, as a failed poster
 * upload), `legacy` (DTOs without the CAN-8231 fields, for a build that
 * predates them) and `latencyMs` (every operation and upload for the key
 * answers that much later, as over a network, CAN-8238).
 */

const OPERATIONS_PATH = '/api/v1/shared-artifacts/operations';
const UPLOAD_PATH = /^\/api\/v1\/shared-artifacts\/uploads\/([0-9a-f-]{36})$/;
const POSTER_PATH = /^\/api\/v1\/shared-artifacts\/([0-9a-f-]{36})\/poster$/;
const STATE_PATH = '/__mock/shared-artifacts/state';
const RESET_PATH = '/__mock/shared-artifacts/reset';
const OPTIONS_PATH = '/__mock/shared-artifacts/options';
const MEDIA_TYPE_HEADER = 'x-canopy-artifact-media-type';
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';

const states = new Map();

function stateFor(key) {
  let state = states.get(key);
  if (!state) {
    state = {
      uploads: new Map(),
      stages: new Map(),
      posterStages: new Map(),
      commits: new Map(),
      artifacts: [],
      failPosterUploads: 0,
      legacy: false,
      latencyMs: 0,
      counters: {
        stages: 0,
        posterStages: 0,
        contentUploads: 0,
        posterUploads: 0,
        posterBytes: 0,
        commits: 0,
        posterReads: 0,
        gets: 0,
      },
    };
    states.set(key, state);
  }
  return state;
}

function json(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

function delay(ms) {
  return ms > 0
    ? new Promise((resolve) => {
        setTimeout(resolve, ms);
      })
    : Promise.resolve();
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function uploadDto(id, byteLength) {
  return {
    id,
    uploadPath: `/api/v1/shared-artifacts/uploads/${id}`,
    expiresAt: '2099-01-01T00:00:00.000Z',
    maxBytes: byteLength,
  };
}

function artifactDto(input) {
  const now = new Date().toISOString();
  return {
    id: input.id,
    kind: input.kind,
    mediaType: input.mediaType,
    title: input.title,
    shareScope: 'private',
    owner: { type: 'user', userId: ACCOUNT_ID, name: 'Avery Park' },
    createdBy: { userId: ACCOUNT_ID, name: 'Avery Park' },
    createdAt: now,
    updatedAt: now,
    public: { enabled: false, publishedAt: null, unpublishedAt: null },
    latestRevision: {
      id: randomUUID(),
      revisionNumber: 1,
      sha256: input.sha256,
      byteLength: input.byteLength,
      mediaType: input.mediaType,
      author: { userId: ACCOUNT_ID, name: 'Avery Park' },
      createdAt: now,
      ...(input.poster === undefined ? {} : { poster: input.poster }),
      ...(input.pageCount === undefined ? {} : { pageCount: input.pageCount }),
    },
    revisionCount: 1,
    takedown: null,
    viewCounts: { total: 0, unique: 0 },
    permissions: {
      canEdit: true,
      canChangeAudience: true,
      canSetPublic: true,
      canUnshare: true,
      canViewAnalytics: true,
      canTakedown: false,
    },
    publicSharingAllowed: true,
  };
}

function sitePageCount(bytes) {
  try {
    const pages = JSON.parse(bytes.toString('utf8'))?.pages;
    return Array.isArray(pages) ? pages.length : undefined;
  } catch {
    return undefined;
  }
}

function operation(state, method, params) {
  const key = params?._meta?.idempotencyKey;
  switch (method) {
    case 'core.sharedArtifact.stage': {
      const replay = state.stages.get(key);
      if (replay) return replay;
      // Posters are staged only with stagePoster (CAN-8247); the strict
      // params schema refuses one here.
      if (params.poster !== undefined)
        throw Object.assign(new Error('Invalid params'), {
          kind: 'invalid_argument',
        });
      state.counters.stages += 1;
      const contentId = randomUUID();
      state.uploads.set(contentId, {
        role: 'content',
        kind: params.kind,
        mediaType: params.mediaType,
        sha256: params.sha256,
        byteLength: params.byteLength,
        poster: undefined,
        posterId: null,
      });
      const result = { upload: uploadDto(contentId, params.byteLength) };
      state.stages.set(key, result);
      return result;
    }
    case 'core.sharedArtifact.stagePoster': {
      const replay = state.posterStages.get(key);
      if (replay) return replay;
      const upload = state.uploads.get(params.uploadId);
      if (!upload || upload.role !== 'content')
        throw Object.assign(new Error('Not found'), { kind: 'not_found' });
      if (upload.committed || upload.posterId !== null)
        throw Object.assign(new Error('Upload not ready'), {
          kind: 'failed_precondition',
          code: 'core.sharedArtifact.uploadNotReady',
        });
      state.counters.posterStages += 1;
      const posterId = randomUUID();
      upload.poster = params.poster;
      upload.posterId = posterId;
      state.uploads.set(posterId, {
        role: 'poster',
        mediaType: params.poster.mediaType,
        byteLength: params.poster.byteLength,
      });
      const result = {
        posterUpload: uploadDto(posterId, params.poster.byteLength),
      };
      state.posterStages.set(key, result);
      return result;
    }
    case 'core.sharedArtifact.commit': {
      const replay = state.commits.get(key);
      if (replay) return replay;
      const upload = state.uploads.get(params.uploadId);
      if (!upload || upload.role !== 'content' || !upload.bytes)
        throw Object.assign(new Error('Upload not ready'), {
          kind: 'failed_precondition',
          code: 'core.sharedArtifact.uploadNotReady',
        });
      state.counters.commits += 1;
      upload.committed = true;
      const poster =
        upload.posterId === null
          ? undefined
          : state.uploads.get(upload.posterId);
      const bound = poster?.bytes === undefined ? undefined : poster;
      const id = randomUUID();
      const artifact = artifactDto({
        id,
        kind: upload.kind,
        mediaType: upload.mediaType,
        title: params.mode?.title ?? 'Untitled artifact',
        sha256: upload.sha256,
        byteLength: upload.byteLength,
        ...(bound === undefined || state.legacy
          ? {}
          : { poster: upload.poster }),
        ...(upload.kind === 'site' && !state.legacy
          ? { pageCount: sitePageCount(upload.bytes) }
          : {}),
      });
      state.artifacts.unshift({
        artifact,
        posterBytes: bound?.bytes,
        posterMediaType: bound?.mediaType,
      });
      const result = { artifact };
      state.commits.set(key, result);
      return result;
    }
    case 'core.sharedArtifact.get': {
      state.counters.gets += 1;
      const found = state.artifacts.find(
        (entry) => entry.artifact.id === params.artifactId,
      );
      if (!found)
        throw Object.assign(new Error('Not found'), { kind: 'not_found' });
      return { artifact: found.artifact };
    }
    case 'core.sharedArtifact.list':
      return {
        artifacts:
          params.view === 'mine'
            ? state.artifacts.map((entry) => entry.artifact)
            : [],
        nextCursor: null,
      };
    default:
      throw Object.assign(new Error(`Unhandled ${method}`), {
        kind: 'capability_unavailable',
      });
  }
}

export async function handleSharedArtifactsRequest(request, response, url) {
  const { pathname } = url;
  if (pathname === STATE_PATH && request.method === 'GET') {
    const key = url.searchParams.get('key') ?? '';
    const state = stateFor(key);
    json(response, 200, {
      counters: state.counters,
      artifacts: state.artifacts.map((entry) => ({
        id: entry.artifact.id,
        kind: entry.artifact.kind,
        title: entry.artifact.title,
        poster: entry.artifact.latestRevision.poster ?? null,
        posterBase64: entry.posterBytes?.toString('base64') ?? null,
        posterMediaType: entry.posterMediaType ?? null,
        dto: entry.artifact,
      })),
    });
    return true;
  }
  if (pathname === OPTIONS_PATH && request.method === 'POST') {
    const state = stateFor(url.searchParams.get('key') ?? '');
    const body = JSON.parse((await readBody(request)).toString('utf8') || '{}');
    if (Number.isInteger(body.failPosterUploads))
      state.failPosterUploads = body.failPosterUploads;
    if (typeof body.legacy === 'boolean') state.legacy = body.legacy;
    if (Number.isInteger(body.latencyMs) && body.latencyMs >= 0)
      state.latencyMs = body.latencyMs;
    json(response, 200, { ok: true });
    return true;
  }
  if (pathname === RESET_PATH && request.method === 'POST') {
    const key = url.searchParams.get('key');
    if (key === null) states.clear();
    else states.delete(key);
    json(response, 200, { ok: true });
    return true;
  }
  if (pathname === OPERATIONS_PATH && request.method === 'POST') {
    const state = stateFor(keyFromBearer(request));
    let parsed;
    try {
      parsed = JSON.parse((await readBody(request)).toString('utf8'));
      await delay(state.latencyMs);
    } catch {
      json(response, 400, {
        error: { kind: 'invalid_argument', message: 'Bad JSON' },
      });
      return true;
    }
    try {
      json(response, 200, {
        result: operation(state, parsed.method, parsed.params),
      });
    } catch (error) {
      json(response, error.kind === 'not_found' ? 404 : 409, {
        error: {
          kind: error.kind ?? 'unavailable',
          message: String(error.message),
          ...(error.code ? { code: error.code } : {}),
        },
      });
    }
    return true;
  }
  const upload = UPLOAD_PATH.exec(pathname);
  if (upload && request.method === 'PUT') {
    const state = stateFor(keyFromBearer(request));
    const staged = state.uploads.get(upload[1]);
    const body = await readBody(request);
    await delay(state.latencyMs);
    if (!staged) {
      json(response, 404, { error: 'Not found' });
      return true;
    }
    if (body.byteLength !== staged.byteLength) {
      json(response, 422, { error: 'Length mismatch' });
      return true;
    }
    if (staged.role === 'poster' && state.failPosterUploads > 0) {
      state.failPosterUploads -= 1;
      json(response, 503, { error: 'Storage is temporarily unavailable' });
      return true;
    }
    staged.bytes = body;
    if (staged.role === 'poster') {
      state.counters.posterUploads += 1;
      state.counters.posterBytes += body.byteLength;
    } else state.counters.contentUploads += 1;
    response.writeHead(204).end();
    return true;
  }
  const poster = POSTER_PATH.exec(pathname);
  if (poster && request.method === 'GET') {
    const state = stateFor(keyFromBearer(request));
    const found = state.artifacts.find(
      (entry) => entry.artifact.id === poster[1],
    );
    if (!found?.posterBytes) {
      response.writeHead(404, { 'content-type': 'application/octet-stream' });
      response.end();
      return true;
    }
    state.counters.posterReads += 1;
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(found.posterBytes.byteLength),
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      [MEDIA_TYPE_HEADER]: found.posterMediaType,
    });
    response.end(found.posterBytes);
    return true;
  }
  return false;
}
