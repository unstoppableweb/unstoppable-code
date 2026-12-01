import type {
  CloudSessionFileContent,
  CloudSessionFileLinkResolution,
  CloudSessionFileListing,
  CloudSessionFileWriteRequest,
} from '@canopy/protocol/cloud-session';
import {
  CoreApiError,
  getCoreFacade,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import { cloudFileLinkPath } from '@/lib/cloud/cloud-file-link-path';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { jsonError } from '@/lib/session-user';

import {
  booleanQuery,
  codedCoreError,
  codedCoreFailure,
  currentSessionChat,
  failure,
  failureResponse,
  integerQuery,
  optionalString,
  ownedFileSession,
  ownedSession,
  sessionFileKey,
  wakeSpendabilityFailure,
  withSessionExecutionClaim,
  type CloudSessionResult,
  type OwnedFileSession,
} from './cloud-session-sandbox-access';

export type CloudSessionFileResult<T> = CloudSessionResult<T>;

/**
 * Whole-file download query. Deliberately narrower than
 * {@link CloudSessionFileReadQuery}: a download has no window, so `offset`,
 * `limit`, and `encoding` are not part of this contract and are ignored if
 * supplied — matching how {@link parseCloudSessionFileReadQuery} treats
 * parameters outside its own contract. Ignoring is the safe direction here:
 * the caller always receives the whole file, never a truncated one that
 * presents itself as complete.
 */
export interface CloudSessionFileDownloadQuery {
  readonly path: string;
  readonly wake?: boolean;
  /** The caller's explicit `?key=`; the chat's sandbox binding decides the rest. */
  readonly key?: string;
}

export interface CloudSessionFileReadQuery {
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly encoding?: 'utf8' | 'base64';
  readonly wake?: boolean;
  /** The caller's explicit `?key=`; the chat's sandbox binding decides the rest. */
  readonly key?: string;
}

/**
 * Classifies an agent-authored href using the worker-reported workspace root,
 * then probes one byte through the existing file-read boundary. No host path is
 * returned to the browser, and missing files intentionally resolve to null.
 */
export async function resolveCloudSessionFileLink(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly href: string;
  readonly core?: CoreFacade;
}): Promise<CloudSessionFileResult<CloudSessionFileLinkResolution>> {
  const chat = await currentSessionChat(args.userId, args.chatId, 'read');
  if (!chat.ok) return chat;
  // A non-waking read: a worktree that cannot execute still serves it.
  const session = ownedFileSession(chat.value, 'read');
  const key = sessionFileKey(undefined, session.sandboxBinding);
  if (!key.ok) return failure(key.status, key.error);
  const core = args.core ?? getCoreFacade();

  let root: CloudSessionFileListing;
  try {
    root = await core.listSessionFiles(
      session.accountId,
      session.coreAgentSessionId,
      { path: '.', depth: 0, wake: false, key: key.key },
    );
  } catch (error) {
    return codedCoreFailure(error);
  }

  const link = cloudFileLinkPath(args.href, root.absolutePath);
  if (link.kind !== 'path') {
    return { ok: true, value: { relativePath: null } };
  }
  const { relativePath } = link;

  try {
    await core.readSessionFile(session.accountId, session.coreAgentSessionId, {
      path: relativePath,
      encoding: 'base64',
      limit: 1,
      wake: false,
      key: key.key,
    });
    return { ok: true, value: { relativePath } };
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      ['FILE_NOT_FOUND', 'PATH_NOT_FOUND', 'PATH_IS_DIRECTORY'].includes(
        error.code ?? '',
      )
    ) {
      return { ok: true, value: { relativePath: null } };
    }
    return codedCoreFailure(error);
  }
}

/**
 * Runs one Core file dispatch that may wake the sandbox under the worktree's
 * execution claim; a non-waking read takes none (it cannot start a sandbox,
 * so nothing archive or recovery fences against).
 */
function wakeClaimed<T>(
  identity: { readonly userId: number; readonly chatId: string },
  session: OwnedFileSession,
  wake: boolean | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return wake === true
    ? withSessionExecutionClaim({
        userId: identity.userId,
        chatId: identity.chatId,
        session,
        kind: 'files',
        run,
      })
    : run();
}

export async function indexCloudSessionFiles(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly url: URL;
  readonly core?: CoreFacade;
}): Promise<Response> {
  const wake = booleanQuery(args.url.searchParams, 'wake');
  const includeHidden = booleanQuery(args.url.searchParams, 'includeHidden');
  const limit = integerQuery(args.url.searchParams, 'limit', 1, 25_000);
  const q = optionalString(args.url.searchParams, 'q');
  if (wake === null) return jsonError(400, 'invalid wake');
  if (includeHidden === null) return jsonError(400, 'invalid includeHidden');
  if (limit === null) return jsonError(400, 'invalid limit');
  if (q !== undefined && q.length > 256) return jsonError(400, 'invalid q');
  const explicitKey = optionalString(args.url.searchParams, 'key');
  const owned = await ownedSession(
    args.userId,
    args.chatId,
    wake === true ? 'wake' : 'read',
    explicitKey,
  );
  if (!owned.ok) return owned.response;
  const key = sessionFileKey(explicitKey, owned.session.sandboxBinding);
  if (!key.ok) return jsonError(key.status, key.error);
  if (wake === true) {
    const failure = await wakeSpendabilityFailure(args.userId, owned.session);
    if (failure !== null) return failureResponse(failure);
  }
  try {
    const result = await wakeClaimed(args, owned.session, wake, () =>
      (args.core ?? getCoreFacade()).indexSessionFiles(
        owned.session.accountId,
        owned.session.coreAgentSessionId,
        {
          ...(q === undefined ? {} : { q }),
          ...(limit === undefined ? {} : { limit }),
          ...(includeHidden === undefined ? {} : { includeHidden }),
          ...(wake === undefined ? {} : { wake }),
          key: key.key,
        },
      ),
    );
    return Response.json(result);
  } catch (error) {
    return codedCoreError(error);
  }
}

export async function listCloudSessionFiles(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly url: URL;
  readonly core?: CoreFacade;
}): Promise<Response> {
  const wake = booleanQuery(args.url.searchParams, 'wake');
  const includeHidden = booleanQuery(args.url.searchParams, 'includeHidden');
  const depth = integerQuery(args.url.searchParams, 'depth', 0, 5);
  const limit = integerQuery(args.url.searchParams, 'limit', 1, 2000);
  if (wake === null) return jsonError(400, 'invalid wake');
  if (includeHidden === null) return jsonError(400, 'invalid includeHidden');
  if (depth === null) return jsonError(400, 'invalid depth');
  if (limit === null) return jsonError(400, 'invalid limit');
  const explicitKey = optionalString(args.url.searchParams, 'key');
  const owned = await ownedSession(
    args.userId,
    args.chatId,
    wake === true ? 'wake' : 'read',
    explicitKey,
  );
  if (!owned.ok) return owned.response;
  const key = sessionFileKey(explicitKey, owned.session.sandboxBinding);
  if (!key.ok) return jsonError(key.status, key.error);
  if (wake === true) {
    const spendabilityFailure = await wakeSpendabilityFailure(
      args.userId,
      owned.session,
    );
    if (spendabilityFailure !== null) {
      return failureResponse(spendabilityFailure);
    }
  }
  // Core forwards the path verbatim (its `query.path ?? '.'` does not catch
  // the empty string) and the runner rejects '' as outside the workspace, so
  // an empty/missing path is forwarded as the runner's '.' root selector.
  const path = args.url.searchParams.get('path');
  try {
    const result = await wakeClaimed(args, owned.session, wake, () =>
      (args.core ?? getCoreFacade()).listSessionFiles(
        owned.session.accountId,
        owned.session.coreAgentSessionId,
        {
          path: path === null || path === '' ? '.' : path,
          ...(depth === undefined ? {} : { depth }),
          ...(limit === undefined ? {} : { limit }),
          ...(wake === undefined ? {} : { wake }),
          ...(includeHidden === undefined ? {} : { includeHidden }),
          key: key.key,
        },
      ),
    );
    return Response.json(result);
  } catch (error) {
    return codedCoreError(error);
  }
}

export function parseCloudSessionFileReadQuery(
  url: URL,
): CloudSessionFileResult<CloudSessionFileReadQuery> {
  const path = url.searchParams.get('path');
  if (path === null || path.length === 0) {
    return failure(400, 'path is required');
  }
  const wake = booleanQuery(url.searchParams, 'wake');
  const limit = integerQuery(url.searchParams, 'limit', 1, 1_048_576);
  const offset = integerQuery(
    url.searchParams,
    'offset',
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const encoding = url.searchParams.get('encoding');
  const key = optionalString(url.searchParams, 'key');
  if (wake === null) return failure(400, 'invalid wake');
  if (limit === null) return failure(400, 'invalid limit');
  if (offset === null) return failure(400, 'invalid offset');
  if (encoding !== null && encoding !== 'utf8' && encoding !== 'base64') {
    return failure(400, 'invalid encoding');
  }
  return {
    ok: true,
    value: {
      path,
      ...(encoding === null ? {} : { encoding }),
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
      ...(wake === undefined ? {} : { wake }),
      ...(key === undefined ? {} : { key }),
    },
  };
}

export async function readCloudSessionFile(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly query: CloudSessionFileReadQuery;
  readonly core?: CoreFacade;
}): Promise<CloudSessionFileResult<CloudSessionFileContent>> {
  const intent = args.query.wake === true ? 'wake' : 'read';
  const chat = await currentSessionChat(
    args.userId,
    args.chatId,
    intent,
    args.query.key,
  );
  if (!chat.ok) return chat;
  const session = ownedFileSession(chat.value, intent);
  const key = sessionFileKey(args.query.key, session.sandboxBinding);
  if (!key.ok) return failure(key.status, key.error);
  if (args.query.wake === true) {
    const spendabilityFailure = await wakeSpendabilityFailure(
      args.userId,
      session,
    );
    if (spendabilityFailure !== null) return spendabilityFailure;
  }
  try {
    const result = await wakeClaimed(args, session, args.query.wake, () =>
      (args.core ?? getCoreFacade()).readSessionFile(
        session.accountId,
        session.coreAgentSessionId,
        { ...args.query, key: key.key },
      ),
    );
    return { ok: true, value: result };
  } catch (error) {
    return codedCoreFailure(error);
  }
}

export function parseCloudSessionFileDownloadQuery(
  url: URL,
): CloudSessionFileResult<CloudSessionFileDownloadQuery> {
  const path = url.searchParams.get('path');
  if (path === null || path.length === 0) {
    return failure(400, 'path is required');
  }
  const wake = booleanQuery(url.searchParams, 'wake');
  const key = optionalString(url.searchParams, 'key');
  if (wake === null) return failure(400, 'invalid wake');
  return {
    ok: true,
    value: {
      path,
      ...(wake === undefined ? {} : { wake }),
      ...(key === undefined ? {} : { key }),
    },
  };
}

/**
 * Resolves ownership and the paid wake boundary, then hands back Core's live
 * byte response for the route to proxy. The upstream body is intentionally
 * neither read nor cloned here: buffering it would defeat the entire point of
 * the streaming download path. A waking download holds its worktree claim only
 * until Core's response arrives; the body streams after the claim settles,
 * like any read.
 */
export async function downloadCloudSessionFile(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly query: CloudSessionFileDownloadQuery;
  readonly signal?: AbortSignal;
  readonly core?: CoreFacade;
}): Promise<CloudSessionFileResult<Response>> {
  const intent = args.query.wake === true ? 'wake' : 'read';
  const chat = await currentSessionChat(
    args.userId,
    args.chatId,
    intent,
    args.query.key,
  );
  if (!chat.ok) return chat;
  const session = ownedFileSession(chat.value, intent);
  const key = sessionFileKey(args.query.key, session.sandboxBinding);
  if (!key.ok) return failure(key.status, key.error);
  if (args.query.wake === true) {
    const spendabilityFailure = await wakeSpendabilityFailure(
      args.userId,
      session,
    );
    if (spendabilityFailure !== null) return spendabilityFailure;
  }
  try {
    const upstream = await wakeClaimed(args, session, args.query.wake, () =>
      (args.core ?? getCoreFacade()).downloadSessionFile(
        session.accountId,
        session.coreAgentSessionId,
        { ...args.query, key: key.key },
        args.signal,
      ),
    );
    return { ok: true, value: upstream };
  } catch (error) {
    return codedCoreFailure(error);
  }
}

function validMtime(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

export async function writeCloudSessionFile(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly request: Request;
  readonly core?: CoreFacade;
}): Promise<Response> {
  const parsed = await readJsonObjectBody(args.request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  if (typeof body.path !== 'string' || body.path.length === 0) {
    return jsonError(400, 'path is required');
  }
  if (typeof body.content !== 'string')
    return jsonError(400, 'content is required');
  if (body.encoding !== 'base64')
    return jsonError(400, 'encoding must be base64');
  if (body.expectedSize !== undefined && !validMtime(body.expectedSize)) {
    return jsonError(400, 'invalid expectedSize');
  }
  if (body.expectedMtimeMs !== undefined && !validMtime(body.expectedMtimeMs)) {
    return jsonError(400, 'invalid expectedMtimeMs');
  }
  const explicitKey = new URL(args.request.url).searchParams.get('key');
  const owned = await ownedSession(
    args.userId,
    args.chatId,
    'mutate',
    explicitKey,
  );
  if (!owned.ok) return owned.response;
  const key = sessionFileKey(explicitKey, owned.session.sandboxBinding);
  if (!key.ok) return jsonError(key.status, key.error);
  const input: CloudSessionFileWriteRequest = {
    path: body.path,
    content: body.content,
    encoding: 'base64',
    ...(body.expectedSize === undefined
      ? {}
      : { expectedSize: body.expectedSize }),
    ...(body.expectedMtimeMs === undefined
      ? {}
      : { expectedMtimeMs: body.expectedMtimeMs }),
  };
  try {
    const result = await withSessionExecutionClaim({
      userId: args.userId,
      chatId: args.chatId,
      session: owned.session,
      kind: 'files',
      run: () =>
        (args.core ?? getCoreFacade()).writeSessionFile(
          owned.session.accountId,
          owned.session.coreAgentSessionId,
          input,
          { key: key.key },
        ),
    });
    return Response.json(result);
  } catch (error) {
    return codedCoreError(error);
  }
}

/** One validated path operation of `mutateCloudSessionPath`. */
type PathMutation =
  | { readonly op: 'create'; readonly path: string }
  | {
      readonly op: 'mkdir' | 'delete';
      readonly input: { readonly path: string; readonly recursive?: boolean };
    }
  | {
      readonly op: 'rename';
      readonly input: { readonly fromPath: string; readonly toPath: string };
    };

function parsePathMutation(
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly mutation: PathMutation }
  | { readonly ok: false; readonly response: Response } {
  if (body.op === 'create') {
    if (typeof body.path !== 'string' || body.path.length === 0) {
      return { ok: false, response: jsonError(400, 'path is required') };
    }
    return { ok: true, mutation: { op: 'create', path: body.path } };
  }
  if (body.op === 'mkdir' || body.op === 'delete') {
    if (typeof body.path !== 'string' || body.path.length === 0) {
      return { ok: false, response: jsonError(400, 'path is required') };
    }
    if (body.recursive !== undefined && typeof body.recursive !== 'boolean') {
      return { ok: false, response: jsonError(400, 'invalid recursive') };
    }
    return {
      ok: true,
      mutation: {
        op: body.op,
        input: {
          path: body.path,
          ...(body.recursive === undefined
            ? {}
            : { recursive: body.recursive }),
        },
      },
    };
  }
  if (body.op === 'rename') {
    if (
      typeof body.fromPath !== 'string' ||
      body.fromPath.length === 0 ||
      typeof body.toPath !== 'string' ||
      body.toPath.length === 0
    ) {
      return {
        ok: false,
        response: jsonError(400, 'fromPath and toPath are required'),
      };
    }
    return {
      ok: true,
      mutation: {
        op: 'rename',
        input: { fromPath: body.fromPath, toPath: body.toPath },
      },
    };
  }
  return { ok: false, response: jsonError(400, 'invalid op') };
}

export async function mutateCloudSessionPath(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly request: Request;
  readonly core?: CoreFacade;
}): Promise<Response> {
  const params = new URL(args.request.url).searchParams;
  const wake = booleanQuery(params, 'wake');
  if (wake === null) return jsonError(400, 'invalid wake');
  const parsed = await readJsonObjectBody(args.request);
  if (!parsed.ok) return parsed.response;
  // An invalid request is refused before the session is resolved (which may
  // continue a rebuilt worktree's chat on a new session), a claim is admitted
  // or Core is called.
  const mutation = parsePathMutation(parsed.body);
  if (!mutation.ok) return mutation.response;
  const owned = await ownedSession(
    args.userId,
    args.chatId,
    wake === true ? 'wake' : 'mutate',
    params.get('key'),
  );
  if (!owned.ok) return owned.response;
  const key = sessionFileKey(params.get('key'), owned.session.sandboxBinding);
  if (!key.ok) return jsonError(key.status, key.error);
  if (wake === true) {
    const failure = await wakeSpendabilityFailure(args.userId, owned.session);
    if (failure !== null) return failureResponse(failure);
  }
  const core = args.core ?? getCoreFacade();
  const { accountId, coreAgentSessionId } = owned.session;
  const options = {
    key: key.key,
    ...(wake === undefined ? {} : { wake }),
  };
  try {
    return await withSessionExecutionClaim({
      userId: args.userId,
      chatId: args.chatId,
      session: owned.session,
      kind: 'files',
      run: async (): Promise<Response> => {
        const { mutation: change } = mutation;
        if (change.op === 'create') {
          // Core treats an omitted expectedMtimeMs as create-only: an existing
          // target returns FILE_CONFLICT before writing. Do not supply a version.
          const written = await core.writeSessionFile(
            accountId,
            coreAgentSessionId,
            { path: change.path, content: '', encoding: 'base64' },
            options,
          );
          // Fail closed if Core ever violates that contract; an update is not a
          // successful New file operation. This check cannot undo a Core write.
          if (!written.created) {
            throw new CoreApiError(
              409,
              'File changed or already exists.',
              'FILE_CONFLICT',
            );
          }
          return Response.json({
            path: written.path,
            kind: 'create',
            mtimeMs: written.mtimeMs,
          });
        }
        if (change.op === 'rename') {
          return Response.json(
            await core.renameSessionPath(
              accountId,
              coreAgentSessionId,
              change.input,
              options,
            ),
          );
        }
        return Response.json(
          change.op === 'mkdir'
            ? await core.mkdirSessionPath(
                accountId,
                coreAgentSessionId,
                change.input,
                options,
              )
            : await core.deleteSessionPath(
                accountId,
                coreAgentSessionId,
                change.input,
                options,
              ),
        );
      },
    });
  } catch (error) {
    return codedCoreError(error);
  }
}
