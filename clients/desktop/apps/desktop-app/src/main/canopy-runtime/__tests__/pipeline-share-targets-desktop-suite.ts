/**
 * CAN-9910: pipelines:shared-organizations-list, pipelines:shared-teams-list
 * and pipelines:cloud-runs-availability go to core-daemon as
 * core.pipeline.shared.organizations.list, core.pipeline.shared.teams.list
 * and core.pipeline.cloudRuns.availability.get. The real daemon reads the
 * lists on its Cloud account (loopback Cloud) and asks a fake hosted web
 * core for its manifest; main sends each read through the shared workflow
 * route and keeps no direct Cloud read while daemon custody is selected.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdtemp as mkdtempAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
  rm as rmAsync,
} from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  CANOPY_RUNTIME_QUERY_DEFINITIONS,
  CanopyOperationError,
} from '@canopy/core-runtime';
import type { CloudAccountAuthorityRead } from '@canopy/core-runtime/node/cloud-account/daemon';
import { createFakeSecretProtection } from '@canopy/core-runtime/platform/testing';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_CLOUD_RUN_OPERATIONS,
  CORE_PIPELINE_SHARE_TARGET_QUERY_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CoreRuntimeManifestGetResultSchema,
  cloudAccountEndpointAuthority,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
} from '@canopy/protocol/pipelines';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import {
  createDaemonPipelineShareTargetsModule,
  createDaemonShareTargetReads,
} from '../../../../../core-daemon/src/pipeline-share-targets';
import type { CanopyCloudAccountEntry } from '../../lib/canopy-cloud-account-store';

const OPERATIONS = [
  'core.pipeline.shared.organizations.list',
  'core.pipeline.shared.teams.list',
  'core.pipeline.cloudRuns.availability.get',
] as const;

const organization: CanopyOrganizationSummary = {
  id: 'org-1',
  name: 'Acme',
  role: 'ADMIN',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  memberCount: 3,
};
const team: CanopyTeamSummary = {
  id: 'team-1',
  name: 'Platform',
  organization,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => resolve(body));
  });
}

function realDaemonSuite(): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix('daemon share pickers and cloud runs availability (CAN-9910)', () => {
    it('serves pipelines:shared-organizations-list, pipelines:shared-teams-list and pipelines:cloud-runs-availability as core.pipeline.shared.organizations.list, core.pipeline.shared.teams.list and core.pipeline.cloudRuns.availability.get to the proven peer only', async () => {
      const calls: string[] = [];
      const rpc: string[] = [];
      let teamsStatus = 200;
      let gatewayPage = false;
      let organizationsBody: unknown = {
        data: [{ ...organization, secret: 'never-crosses' }],
      };
      let served: readonly string[] = CORE_PIPELINE_CLOUD_RUN_OPERATIONS;
      const server = createServer((req, res) => {
        void readBody(req).then((body) => {
          res.setHeader('content-type', 'application/json');
          const url = req.url ?? '';
          if (url.startsWith('/.well-known/')) return res.end('{}');
          if (url.endsWith('/account')) return res.end('{"id":"test-account"}');
          if (url.startsWith('/api/v1/experiments/'))
            return res.end('{"choices":{}}');
          // The hosted web core: open, hello, manifest, close.
          if (url === '/api/cloud/core/connections' && gatewayPage) {
            res.writeHead(401, { 'content-type': 'text/html' });
            return res.end('<html>Sign in to Wi-Fi</html>');
          }
          if (url === '/api/cloud/core/connections')
            return res.end(
              JSON.stringify({ connectionId: 'c-1', connectionToken: 'cwc_t' }),
            );
          if (url.startsWith('/api/cloud/core/connections/')) {
            if (req.method === 'DELETE') return res.writeHead(204).end();
            if (req.method !== 'POST') return res.writeHead(404).end();
            const message: unknown = JSON.parse(body || 'null');
            if (
              typeof message !== 'object' ||
              message === null ||
              !('id' in message) ||
              !('method' in message) ||
              typeof message.method !== 'string'
            )
              return res.writeHead(202).end();
            rpc.push(message.method);
            if (message.method === 'core.runtime.initialize')
              return res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: message.id,
                  result: {
                    capabilities: { operations: ['core.runtime.manifest.get'] },
                    authentication: { principal: { userId: 'test-account' } },
                  },
                }),
              );
            return res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                result: {
                  runtime: {
                    runtimeId: 'web-core',
                    hostId: 'web',
                    authorityId: null,
                    profile: 'core',
                    daemonEpoch: 'e-1',
                    protocolVersions: [1],
                    state: 'ready',
                  },
                  generatedAt: '2026-12-21T00:00:00.000Z',
                  operations: CORE_PIPELINE_CLOUD_RUN_OPERATIONS.map(
                    (name) => ({
                      name,
                      kind: 'query',
                      version: 1,
                      placement: 'core-only',
                      requiredGrants: [],
                      available: served.includes(name),
                    }),
                  ),
                },
              }),
            );
          }
          calls.push(
            `${req.method} ${url} ${req.headers.authorization ?? '-'}`,
          );
          if (url.startsWith('/api/v1/desktop-app/organizations'))
            return res.end(JSON.stringify(organizationsBody));
          if (url.startsWith('/api/v1/desktop-app/teams')) {
            if (teamsStatus !== 200)
              return res
                .writeHead(teamsStatus)
                .end('{"error":{"message":"csk_leaked_secret_value"}}');
            return res.end(JSON.stringify({ data: [team] }));
          }
          res.writeHead(404).end('{"error":"Not found"}');
        });
      });
      const root = await realpathAsync(
        await mkdtempAsync(join(tmpdir(), 'share-targets-')),
      );
      try {
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('No listening port');
        const cloud = {
          baseUrl: 'http://127.0.0.1:' + address.port,
          wellKnownNamespace: 'canopy',
          apiNamespace: 'desktop-app',
        };
        const ownerSecret = randomBytes(32);
        const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
        const daemon = await startCanopyDaemon({
          dataRoot: root,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(root, 'secure'),
          coworkManagedDirName: '.canopy',
          environment: process.env,
          ownerSecret,
          secretProtectionFor: () => kit.port,
          cloudAccount: { cloud, activationSelected: true },
        });
        try {
          const dataRootHash = createHash('sha256').update(root).digest('hex');
          const secret = await readFileAsync(
            daemon.descriptor.tokenRef,
            'utf8',
          );
          for (const peer of [false, true]) {
            const client = await connectCanopyClient({
              endpoint: {
                kind: 'socket',
                path: daemon.descriptor.endpoint.path,
                auth: { secret, dataRootHash },
              },
              ...(peer && {
                desktopPeerProof: (id: string): string =>
                  createCanopyDesktopPeerProof(ownerSecret, id, dataRootHash),
              }),
              clientName: 'pipeline-share-targets',
              clientVersion: '0',
              definitions: {
                queries: {
                  ...CANOPY_RUNTIME_QUERY_DEFINITIONS,
                  ...CORE_PIPELINE_SHARE_TARGET_QUERY_DEFINITIONS,
                },
                instructions: {
                  ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
                  ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
                },
                streams: {},
              },
            });
            try {
              await client.instruction('core.client.lease.acquire', {
                clientInstanceId: 'share-targets-' + peer,
                interfaceKind: 'desktop',
                label: 'Share targets',
                interactive: false,
                foreground: false,
                renewalIntervalMs: 1000,
                _meta: { idempotencyKey: 'share-targets-lease-' + peer },
              });
              const manifest = CoreRuntimeManifestGetResultSchema.parse(
                await client.query('core.runtime.manifest.get', {}),
              );
              for (const name of OPERATIONS)
                expect(
                  manifest.operations.some(
                    (op) => op.available && op.name === name,
                  ),
                ).toBe(peer);
              if (!peer) continue;
              const apiKey = 'csk-share-targets-test';
              await client.instruction(
                'core.integration.cloudAccount.provision',
                {
                  entry: {
                    apiKey,
                    account: {
                      id: 'test-account',
                      name: 'Test',
                      email: 'test@example.com',
                      role: 'ADMIN',
                    },
                    authMode: 'oauth',
                    credentialSource: 'oauth_desktop',
                    createdAt: '2026-12-01T00:00:00.000Z',
                    updatedAt: '2026-12-01T00:00:00.000Z',
                  },
                  endpointAuthority: cloudAccountEndpointAuthority(cloud),
                  expectedCredentialDigest: null,
                  expectedCredentialGeneration: 0,
                },
              );
              const binding = {
                credentialGeneration: 1,
                _meta: { expectedCloudAccountId: 'test-account' },
              };
              // Another account is refused before any Cloud call.
              await expect(
                client.query('core.pipeline.shared.organizations.list', {
                  ...binding,
                  _meta: { expectedCloudAccountId: 'other' },
                }),
              ).rejects.toMatchObject({
                payload: {
                  kind: 'failed_precondition',
                  code: 'core.pipeline.shared.accountMismatch',
                },
              });
              expect(calls).toEqual([]);
              // Filters reach the Cloud; unknown keys do not come back.
              await expect(
                client.query('core.pipeline.shared.organizations.list', {
                  q: 'ac',
                  limit: 20,
                  ...binding,
                }),
              ).resolves.toEqual({ data: [organization] });
              await expect(
                client.query('core.pipeline.shared.teams.list', {
                  id: 'team-1',
                  limit: 1,
                  ...binding,
                }),
              ).resolves.toEqual({ data: [team] });
              expect(calls).toEqual([
                `GET /api/v1/desktop-app/organizations?limit=20&q=ac Bearer ${apiKey}`,
                `GET /api/v1/desktop-app/teams?id=team-1&limit=1 Bearer ${apiKey}`,
              ]);
              // A refusal carries its status only, never server text.
              teamsStatus = 403;
              const refused: unknown = await client
                .query('core.pipeline.shared.teams.list', binding)
                .catch((error: unknown) => error);
              expect(refused).toMatchObject({
                payload: {
                  kind: 'permission_denied',
                  code: 'core.pipeline.shared.capabilityUnavailable',
                  details: { httpStatus: 403, validatedServerError: true },
                },
              });
              expect(JSON.stringify(refused)).not.toContain('csk_leaked');
              // An unreadable page is the typed invalid result.
              organizationsBody = { data: [{ id: 'org-1' }] };
              await expect(
                client.query(
                  'core.pipeline.shared.organizations.list',
                  binding,
                ),
              ).rejects.toMatchObject({
                payload: {
                  kind: 'internal',
                  details: { invalidCloudResult: true },
                },
              });
              // A gateway's 401 page on the availability read leaves the
              // session valid: the next list is still served.
              gatewayPage = true;
              await expect(
                client.query(
                  'core.pipeline.cloudRuns.availability.get',
                  binding,
                ),
              ).resolves.toEqual({ pipelineCloudRuns: false });
              gatewayPage = false;
              organizationsBody = { data: [organization] };
              await expect(
                client.query(
                  'core.pipeline.shared.organizations.list',
                  binding,
                ),
              ).resolves.toEqual({ data: [organization] });
              // Cloud runs: the web core's manifest, on the daemon account.
              await expect(
                client.query(
                  'core.pipeline.cloudRuns.availability.get',
                  binding,
                ),
              ).resolves.toEqual({ pipelineCloudRuns: true });
              expect(rpc).toEqual([
                'core.runtime.initialize',
                'core.runtime.manifest.get',
              ]);
              // Another account or generation reads false, with no call.
              await expect(
                client.query('core.pipeline.cloudRuns.availability.get', {
                  credentialGeneration: 2,
                  _meta: { expectedCloudAccountId: 'test-account' },
                }),
              ).resolves.toEqual({ pipelineCloudRuns: false });
              expect(rpc).toHaveLength(2);
              // Cached per generation: the same answer, no second read.
              served = CORE_PIPELINE_CLOUD_RUN_OPERATIONS.slice(1);
              await expect(
                client.query(
                  'core.pipeline.cloudRuns.availability.get',
                  binding,
                ),
              ).resolves.toEqual({ pipelineCloudRuns: true });
              expect(rpc).toHaveLength(2);
            } finally {
              await client.close();
            }
          }
        } finally {
          await daemon.stop('test');
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rmAsync(root, { recursive: true, force: true });
      }
    }, 30000);
  });
}

function desktopRouteSuite(): void {
  describe('main sends the share pickers and cloud runs availability through the daemon (CAN-9910)', () => {
    afterEach(() => jest.restoreAllMocks());

    it('names the registered channels', () => {
      expect(PIPELINE_CHANNELS.SHARED_ORGANIZATIONS_LIST).toBe(
        'pipelines:shared-organizations-list',
      );
      expect(PIPELINE_CHANNELS.SHARED_TEAMS_LIST).toBe(
        'pipelines:shared-teams-list',
      );
      expect(PIPELINE_CHANNELS.CLOUD_RUNS_AVAILABILITY).toBe(
        'pipelines:cloud-runs-availability',
      );
    });

    it('pipelines:shared-organizations-list and pipelines:shared-teams-list read core.pipeline.shared.organizations.list and core.pipeline.shared.teams.list, never the Cloud from main', async () => {
      const route = await import('../../pipelines/daemon-share-targets-route');
      const cloudClient = await import('../../canopy-cloud/client');
      const serverClient = await import('../../pipelines/canopy-server-client');
      const direct = jest.spyOn(cloudClient, 'requestCanopyCloudJson');
      const organizations = jest
        .spyOn(route.pipelineShareTargetsDaemon, 'organizations')
        .mockResolvedValue({ data: [organization] });
      const teams = jest
        .spyOn(route.pipelineShareTargetsDaemon, 'teams')
        .mockResolvedValue({ data: [team] });
      const bound = { timeoutMs: 5_000, signal: new AbortController().signal };
      await expect(
        serverClient.listSharedOrganizations({ q: 'ac', limit: 20 }, bound),
      ).resolves.toEqual({ data: [organization] });
      expect(organizations).toHaveBeenCalledWith({ q: 'ac', limit: 20 }, bound);
      await expect(
        serverClient.listSharedTeams({ id: 'team-1' }),
      ).resolves.toEqual({ data: [team] });
      expect(teams).toHaveBeenCalledWith({ id: 'team-1' }, undefined);
      expect(direct).not.toHaveBeenCalled();
    });

    it('the route sends each query with the admitted binding and the dialog bound', async () => {
      const sent: Array<{ method: string; params: unknown; aborted: boolean }> =
        [];
      const outer = new AbortController();
      const dialog = new AbortController();
      await jest
        .isolateModulesAsync(async () => {
          jest.doMock('../../pipelines/daemon-shared-route', () => ({
            route: async (
              snapshot: unknown,
              options: { write: boolean },
              send: (
                client: unknown,
                binding: unknown,
                signal: AbortSignal,
              ) => Promise<unknown>,
            ): Promise<unknown> => {
              expect(snapshot).toBeUndefined();
              expect(options).toEqual({ write: false });
              return send(
                {
                  query: (
                    method: string,
                    params: unknown,
                    opts: { signal: AbortSignal },
                  ): Promise<unknown> => {
                    if (method === 'core.pipeline.shared.organizations.list')
                      dialog.abort();
                    sent.push({ method, params, aborted: opts.signal.aborted });
                    if (method === 'core.pipeline.cloudRuns.availability.get')
                      return Promise.reject(new Error('unreachable'));
                    return Promise.resolve({ data: [] });
                  },
                },
                {
                  credentialGeneration: 4,
                  _meta: { expectedCloudAccountId: 'acct' },
                },
                outer.signal,
              );
            },
          }));
          const { pipelineShareTargetsDaemon } =
            await import('../../pipelines/daemon-share-targets-route');
          // The dialog left during the call: its bound ends the read.
          await expect(
            pipelineShareTargetsDaemon.organizations(
              { q: 'ac', limit: 5 },
              { timeoutMs: 1_000, signal: dialog.signal },
            ),
          ).rejects.toMatchObject({ code: 'network-error', failedRead: true });
          await pipelineShareTargetsDaemon.teams({ id: 'team-1' });
          // Fails closed when the daemon cannot answer.
          await expect(
            pipelineShareTargetsDaemon.cloudRunsAvailability(),
          ).resolves.toEqual({ pipelineCloudRuns: false });
        })
        .finally(() => {
          // A mock factory outlives the isolated registry.
          jest.dontMock('../../pipelines/daemon-shared-route');
        });
      const binding = {
        credentialGeneration: 4,
        _meta: { expectedCloudAccountId: 'acct' },
      };
      expect(sent).toEqual([
        {
          method: 'core.pipeline.shared.organizations.list',
          // The dialog's bound reaches the daemon call and each attempt.
          params: { q: 'ac', limit: 5, attemptTimeoutMs: 1_000, ...binding },
          aborted: true,
        },
        {
          method: 'core.pipeline.shared.teams.list',
          params: { id: 'team-1', ...binding },
          aborted: false,
        },
        {
          method: 'core.pipeline.cloudRuns.availability.get',
          params: binding,
          aborted: false,
        },
      ]);
    });

    it('pipelines:cloud-runs-availability reads core.pipeline.cloudRuns.availability.get each time and fails closed, and an injected source still reads the manifest', async () => {
      const route = await import('../../pipelines/daemon-share-targets-route');
      const runs = await import('../../pipelines/cloud-pipeline-runs');
      const daemonRead = jest
        .spyOn(route.pipelineShareTargetsDaemon, 'cloudRunsAvailability')
        .mockResolvedValueOnce({ pipelineCloudRuns: false })
        .mockResolvedValueOnce({ pipelineCloudRuns: true })
        .mockRejectedValueOnce(new Error('daemon gone'));
      // No copy in main: a sign-in within the minute is seen at once.
      await expect(runs.readPipelineCloudRunsAvailability()).resolves.toEqual({
        pipelineCloudRuns: false,
      });
      await expect(runs.readPipelineCloudRunsAvailability()).resolves.toEqual({
        pipelineCloudRuns: true,
      });
      await expect(runs.readPipelineCloudRunsAvailability()).resolves.toEqual({
        pipelineCloudRuns: false,
      });
      expect(daemonRead).toHaveBeenCalledTimes(3);
      runs.resetPipelineCloudRunsAvailability();
      const manifest = jest.fn().mockResolvedValue(
        CORE_PIPELINE_CLOUD_RUN_OPERATIONS.map((name) => ({
          name,
          available: true,
        })),
      );
      await expect(
        runs.readPipelineCloudRunsAvailability({
          manifest,
          preflight: jest.fn(),
          start: jest.fn(),
          request: jest.fn(),
        }),
      ).resolves.toEqual({ pipelineCloudRuns: true });
      expect(manifest).toHaveBeenCalledTimes(1);
      expect(daemonRead).toHaveBeenCalledTimes(3);
      runs.resetPipelineCloudRunsAvailability();
    });
  });
}

const ACCOUNT_ID = 'acct-share';
const API_KEY = 'csk_share_targets_golden';

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** The daemon's custody, whose refusal notifies twice as the real one does. */
class FakeAuthority {
  readonly recorded: number[] = [];
  /** Awaited inside each custody read, by its number from 1. */
  beforeRead: (read: number) => Promise<void> = () => Promise.resolve();
  private reads = 0;
  private sessionExpired = false;
  private readonly listeners = new Set<() => void>();

  read = async (): Promise<CloudAccountAuthorityRead> => {
    this.reads += 1;
    await this.beforeRead(this.reads);
    return {
      kind: 'ok',
      record: { apiKey: API_KEY, accountId: ACCOUNT_ID } as never,
      credentialGeneration: 1,
      sessionExpired: this.sessionExpired,
    };
  };
  beginProbe = (): object => ({});
  onAccountChanged = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  };
  recordCredentialRejected = (generation: number): Promise<unknown> => {
    this.recorded.push(generation);
    this.sessionExpired = true;
    for (const listener of this.listeners) listener();
    return Promise.resolve({ kind: 'recorded' });
  };
}

/**
 * Main's real route over a fake admitted connection to the daemon's real
 * share target handlers, whose Cloud is `respond`.
 */
async function routedToDaemon(
  respond: (url: URL, signal: AbortSignal) => Promise<Response>,
  options: { signedOut?: boolean; connect?: () => Promise<void> } = {},
): Promise<{
  authority: FakeAuthority;
  sent: string[];
  /** Each call's `_meta.deadlineAt`. */
  deadlines: unknown[];
}> {
  const store = await import('../../lib/canopy-cloud-account-store');
  const access = await import('../electron-daemon-access');
  const paths = await import('../../lib/paths');
  const { cloudAccountCredentialDigest } =
    await import('../../canopy-cloud/daemon-account-route');
  // The socket client's error, from the registry the route loads: earlier
  // suites in this file reset the modules, and the route checks the class.
  const { CanopyClientError } = await import('@canopy/core-client');
  const entry: CanopyCloudAccountEntry = {
    apiKey: API_KEY,
    capabilities: [],
    account: {
      id: ACCOUNT_ID,
      email: 'share@example.com',
      name: 'share',
      role: 'DEVELOPER',
    },
    organizations: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  jest.spyOn(store, 'readCanopyCloudAccountWithStatus').mockResolvedValue({
    status: 'ok',
    entry: options.signedOut ? null : entry,
  });
  jest.spyOn(store, 'peekCanopyCloudAccount').mockReturnValue(entry);
  jest
    .spyOn(await import('../../canopy-cloud/config'), 'getCanopyCloudBaseUrl')
    .mockReturnValue('https://cloud.test');
  jest
    .spyOn(
      await import('../../canopy-cloud/daemon-account-provisioning'),
      'daemonCloudAccountAdmissionIdentity',
    )
    .mockResolvedValue(ACCOUNT_ID);
  jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
    authorityId: 'golden-authority',
    canonicalDataRoot: paths.getDataDir(),
  });
  const authority = new FakeAuthority();
  const { queries } = createDaemonPipelineShareTargetsModule({
    reads: createDaemonShareTargetReads(
      { authority } as never,
      {
        baseUrl: 'https://cloud.test',
        wellKnownNamespace: 'canopy',
        apiNamespace: 'desktop-app',
      },
      (input, init) =>
        respond(
          new URL(input instanceof Request ? input.url : String(input)),
          init?.signal ?? new AbortController().signal,
        ),
    ),
    cloudRunsAvailable: () => Promise.resolve(false),
  }).handlers;
  const sent: string[] = [];
  const deadlines: unknown[] = [];
  const query = async (
    name: string,
    { _meta, ...params }: Record<string, unknown>,
    { signal }: { signal: AbortSignal },
  ): Promise<unknown> => {
    if (name === 'core.integration.cloudAccount.custody.get')
      return {
        state: 'active',
        endpointAuthority: params.endpointAuthority,
        credentialDigest: cloudAccountCredentialDigest(API_KEY),
        credentialGeneration: 1,
        sessionExpired: false,
      };
    sent.push(name);
    if (typeof _meta === 'object' && _meta !== null && 'deadlineAt' in _meta)
      deadlines.push(_meta.deadlineAt);
    const handler = queries[name];
    if (!handler) throw new Error(`No handler for ${name}`);
    try {
      return await handler(params, {
        signal,
        metadata: _meta,
      } as never);
    } catch (error) {
      throw error instanceof CanopyOperationError
        ? new CanopyClientError(error.payload)
        : error;
    }
  };
  jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
    get: async () => {
      await options.connect?.();
      return { client: { query }, signal: new AbortController().signal };
    },
  } as never);
  return { authority, sent, deadlines };
}

function refusalSuite(): void {
  describe('main sends the share pickers and cloud runs availability through the daemon: refusals and limits (CAN-9910, CAN-9628)', () => {
    afterEach(() => jest.restoreAllMocks());

    const SECRET = 'server text csk_never_crosses';
    it.each([
      [
        'a Cloud 401',
        (): Response => jsonReply(401, { error: SECRET }),
        'authentication',
        1,
      ],
      [
        'a Cloud 403',
        (): Response => jsonReply(403, { error: { message: SECRET } }),
        'permission',
        0,
      ],
      [
        "a gateway's HTML 401",
        (): Response =>
          new Response(`<html>${SECRET}</html>`, {
            status: 401,
            headers: { 'content-type': 'text/html' },
          }),
        'connection',
        0,
      ],
      [
        'a JSON 401 without the error envelope',
        (): Response => jsonReply(401, { detail: SECRET }),
        'connection',
        0,
      ],
    ])(
      'sharing a workflow with a team reports %s from core.pipeline.shared.teams.list as it is',
      async (_name, respond, kind, recorded) => {
        const { authority, sent } = await routedToDaemon(() =>
          Promise.resolve(respond()),
        );
        const lanes = await import('../../pipelines/resource-lanes');
        jest
          .spyOn(lanes, 'pipelineResourceContextEnabled')
          .mockReturnValue(true);
        jest.spyOn(lanes, 'pipelineContextSnapshot').mockResolvedValue('[]');
        const { authorizeSharedPipelineCreate } =
          await import('../../pipelines/canopy-server-client');
        const { toShareOperationResult } =
          await import('../../sharing/share-operation-result');
        const result = await toShareOperationResult(() =>
          authorizeSharedPipelineCreate({
            rawPipeline: 'name: Shared\njobs: {}\n',
            shareScope: 'team',
            teamId: 'team-1',
          }),
        );
        expect(result).toMatchObject({
          ok: false,
          failure: {
            kind,
            commitState: 'not-committed',
            retryable: kind === 'connection',
          },
        });
        expect(JSON.stringify(result)).not.toContain('never_crosses');
        expect(sent).toEqual(['core.pipeline.shared.teams.list']);
        expect(authority.recorded).toHaveLength(recorded);
      },
    );

    it('reports two simultaneous 401s of the pickers both as authentication', async () => {
      let arrived = 0;
      let bothArrived: () => void = () => undefined;
      const both = new Promise<void>((resolve) => {
        bothArrived = resolve;
      });
      const { authority } = await routedToDaemon(async () => {
        arrived += 1;
        if (arrived === 2) bothArrived();
        await both;
        return jsonReply(401, { error: 'Unauthorized' });
      });
      // Reads 1 and 2 lease; 3 and 4 check the account after the replies. The
      // second check is still reading when the first reply's 401 is recorded.
      authority.beforeRead = async (read): Promise<void> => {
        while (read === 4 && authority.recorded.length === 0)
          await new Promise((resolve) => setImmediate(resolve));
      };
      const client = await import('../../pipelines/canopy-server-client');
      const { toShareOperationResult } =
        await import('../../sharing/share-operation-result');
      const results = await Promise.all([
        toShareOperationResult(
          () => client.listSharedOrganizations({}),
          'access',
        ),
        toShareOperationResult(() => client.listSharedTeams({}), 'access'),
      ]);
      for (const result of results)
        expect(result).toMatchObject({
          ok: false,
          failure: { kind: 'authentication', retryable: false },
        });
    });

    it("ends a hanging Cloud attempt at the dialog's attempt limit and answers from the retry", async () => {
      let attempts = 0;
      const { sent } = await routedToDaemon((_url, signal) => {
        attempts += 1;
        if (attempts > 1)
          return Promise.resolve(jsonReply(200, { data: [team] }));
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      });
      const { listSharedTeams } =
        await import('../../pipelines/canopy-server-client');
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 3_000);
      try {
        await expect(
          listSharedTeams({}, { timeoutMs: 50, signal: deadline.signal }),
        ).resolves.toEqual({ data: [team] });
      } finally {
        clearTimeout(timer);
      }
      expect(attempts).toBe(2);
      expect(sent).toEqual(['core.pipeline.shared.teams.list']);
    });

    it('ends the read with the dialog while the daemon is still connecting, and sends nothing after', async () => {
      let connecting: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        connecting = resolve;
      });
      let connected: () => void = () => undefined;
      const { sent } = await routedToDaemon(
        () => Promise.resolve(jsonReply(200, { data: [organization] })),
        {
          connect: () => {
            connecting();
            return new Promise<void>((resolve) => {
              connected = resolve;
            });
          },
        },
      );
      const { listSharedOrganizations } =
        await import('../../pipelines/canopy-server-client');
      const dialog = new AbortController();
      const read = listSharedOrganizations(
        {},
        { timeoutMs: 4_000, signal: dialog.signal },
      ).catch((error: unknown) => error);
      await started;
      dialog.abort();
      const error = await read;
      expect(error).toMatchObject({ code: 'network-error', failedRead: true });
      expect(String(error)).toContain('request timed out.');
      connected();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sent).toEqual([]);
    });

    it('lists every organization when one has a role this build does not know, and keeps no such role', async () => {
      const unknown = { ...organization, id: 'org-2', role: 'BILLING_OWNER' };
      const withoutRole = { ...unknown, role: undefined };
      await routedToDaemon((url) =>
        Promise.resolve(
          jsonReply(200, {
            data: url.pathname.endsWith('/teams')
              ? [{ ...team, organization: unknown }, team]
              : [unknown, organization],
          }),
        ),
      );
      const { listSharedOrganizations, listSharedTeams } =
        await import('../../pipelines/canopy-server-client');
      const organizations = await listSharedOrganizations({});
      expect(organizations).toEqual({ data: [withoutRole, organization] });
      expect(organizations.data[0]?.role).toBeUndefined();
      const teams = await listSharedTeams({});
      expect(teams).toEqual({
        data: [{ ...team, organization: withoutRole }, team],
      });
      expect(JSON.stringify([organizations, teams])).not.toContain('BILLING');
    });

    it("sends the dialog's end to the daemon as the call's deadline", async () => {
      const { sent, deadlines } = await routedToDaemon(() =>
        Promise.resolve(jsonReply(200, { data: [team] })),
      );
      const { listSharedTeams } =
        await import('../../pipelines/canopy-server-client');
      const { withDialogReadBound } = await import('../../canopy-cloud/client');
      const before = Date.now();
      await expect(
        withDialogReadBound((bound) => listSharedTeams({}, bound)),
      ).resolves.toEqual({ data: [team] });
      expect(sent).toHaveLength(1);
      const deadline = Date.parse(String(deadlines[0]));
      expect(deadline).toBeGreaterThanOrEqual(before + 8_000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + 8_000);
    });

    it('words a failed picker for every share dialog, not for workflows', async () => {
      const messages: string[] = [];
      const read = async (
        respond: () => Response,
        options: { signedOut?: boolean } = {},
      ): Promise<unknown> => {
        await routedToDaemon(() => Promise.resolve(respond()), options);
        const { listSharedTeams } =
          await import('../../pipelines/canopy-server-client');
        const error = await listSharedTeams({}).catch(
          (caught: unknown) => caught,
        );
        messages.push(String(error));
        jest.restoreAllMocks();
        return error;
      };
      await expect(
        read(() => jsonReply(200, { data: [] }), { signedOut: true }),
      ).resolves.toMatchObject({ code: 'missing-api-key' });
      await expect(
        read(() => jsonReply(200, { data: 'not a list' })),
      ).resolves.toMatchObject({ code: 'invalid-response', failedRead: true });
      for (const status of [400, 401, 403, 404, 429, 500])
        await expect(
          read(() => jsonReply(status, { error: 'server text' })),
        ).resolves.toMatchObject({
          code: 'http-error',
          status,
          isValidatedServerError: true,
          failedRead: true,
        });
      expect(messages[0]).toContain('API key is required.');
      expect(messages[1]).toContain("Couldn't load teams or organizations.");
      expect(messages.join('\n')).not.toMatch(
        /workflow|access-removed|server text/i,
      );
    });
  });
}

export function registerPipelineShareTargetsDesktopSuite(): void {
  realDaemonSuite();
  desktopRouteSuite();
  refusalSuite();
}
