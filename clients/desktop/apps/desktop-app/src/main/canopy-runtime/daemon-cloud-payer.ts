import { createHash, randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { claudeChildHome } from '@canopy/core-platform/claude-place';
import type { GatewayRequestSigner } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import {
  CLAUDE_BROKER_FORWARD_HEADERS,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from '@canopy/core-runtime/node/model-broker/broker-routes';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  claudeProjectSettingsFiles,
  claudeSettingsMay,
  hostClaudeManagedSettings,
} from '@canopy/execution-engine/node/claude/claude-settings';
import type * as CloudSigners from './cloud-signers';
import {
  endpointOf,
  headersOf,
  holdRoute,
  isTurnedOff,
  namesOtherClaudeService,
  sideModelsOf,
  type OwnKeyBroker,
} from './daemon-own-key-lease';
import type { OwnKeyRouteLease } from './daemon-turn-credentials';

type Environment = Readonly<Record<string, string | undefined>>;

type CloudCredential =
  | { readonly kind: 'bearer'; readonly token: string }
  | {
      readonly kind: 'aws_keys' | 'aws_chain';
      readonly access: CloudSigners.AwsAccess;
    }
  | { readonly kind: 'google'; readonly keyFile?: string };

export interface CloudClaude {
  readonly service: 'bedrock' | 'vertex';
  readonly region: string;
  readonly project?: string;
  readonly upstreamUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly sideModels: Readonly<Record<string, string>>;
  readonly credential: CloudCredential;
}

const PLACE = /^[a-z0-9-]{1,64}$/;

const READ_FROM_PROCESS = {
  aws: [
    'HOME',
    'USERPROFILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ROLE_ARN',
    'AWS_ROLE_SESSION_NAME',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
    'AWS_EC2_METADATA_DISABLED',
    'AWS_STS_REGIONAL_ENDPOINTS',
  ],
  google: [
    'HOME',
    'USERPROFILE',
    'CLOUDSDK_CONFIG',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ],
} as const;

const UNSERVED = {
  bedrock: [
    'ANTHROPIC_BEDROCK_SERVICE_TIER',
    'AWS_ENDPOINT_URL',
    'AWS_ENDPOINT_URL_BEDROCK',
    'AWS_ENDPOINT_URL_BEDROCK_RUNTIME',
    'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  ],
  vertex: ['CLAUDE_CODE_SKIP_VERTEX_AUTH', 'CLOUDSDK_AUTH_ACCESS_TOKEN'],
} as const;

const OTHER_PAYERS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const;

function awsCredential(
  read: (name: string) => string,
  sameInProcess: (names: readonly string[]) => boolean,
): CloudCredential | null {
  const token = read('AWS_BEARER_TOKEN_BEDROCK');
  if (token) return { kind: 'bearer', token };
  const profile = read('AWS_PROFILE');
  const accessKeyId = read('AWS_ACCESS_KEY_ID');
  const secretAccessKey = read('AWS_SECRET_ACCESS_KEY');
  const sessionToken = read('AWS_SESSION_TOKEN');
  if (!profile && accessKeyId && secretAccessKey)
    return {
      kind: 'aws_keys',
      access: {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken && { sessionToken }),
      },
    };
  if (!sameInProcess(READ_FROM_PROCESS.aws)) return null;
  const configFilepath = read('AWS_CONFIG_FILE');
  const filepath = read('AWS_SHARED_CREDENTIALS_FILE');
  return {
    kind: 'aws_chain',
    access: {
      ...(profile && { profile }),
      ...(configFilepath && { configFilepath }),
      ...(filepath && { filepath }),
    },
  };
}

const vertexHost = (region: string): string =>
  region === 'global'
    ? 'aiplatform.googleapis.com'
    : region === 'us' || region === 'eu'
      ? `aiplatform.${region}.rep.googleapis.com`
      : `${region}-aiplatform.googleapis.com`;

export function readCloudClaude(
  env: Environment,
  ofProcess: Environment = process.env,
): CloudClaude | null {
  const read = (name: string): string => (env[name] ?? '').trim();
  const sameInProcess = (names: readonly string[]): boolean =>
    names.every((name) => read(name) === (ofProcess[name] ?? '').trim());
  const onBedrock = !isTurnedOff(read('CLAUDE_CODE_USE_BEDROCK'));
  const onVertex = !isTurnedOff(read('CLAUDE_CODE_USE_VERTEX'));
  const service = onBedrock ? 'bedrock' : 'vertex';
  if (
    onBedrock === onVertex ||
    namesOtherClaudeService(env, [
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
    ]) ||
    [...OTHER_PAYERS, ...UNSERVED[service]].some((name) => read(name) !== '')
  )
    return null;
  const headers = headersOf(read('ANTHROPIC_CUSTOM_HEADERS'));
  if (!headers) return null;
  const sideModels = sideModelsOf(env);
  if (service === 'bedrock') {
    const region = read('AWS_REGION') || read('AWS_DEFAULT_REGION');
    const smallModelRegion = read('ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION');
    const named = read('ANTHROPIC_BEDROCK_BASE_URL');
    const upstreamUrl = endpointOf(
      named || `https://bedrock-runtime.${region}.amazonaws.com`,
    );
    const credential = awsCredential(read, sameInProcess);
    if (
      !PLACE.test(region) ||
      (smallModelRegion !== '' && smallModelRegion !== region) ||
      (named === '' && region.startsWith('cn-')) ||
      !upstreamUrl ||
      !credential
    )
      return null;
    return { service, region, upstreamUrl, headers, sideModels, credential };
  }
  const region = read('CLOUD_ML_REGION');
  const project = read('ANTHROPIC_VERTEX_PROJECT_ID');
  const upstreamUrl = endpointOf(
    read('ANTHROPIC_VERTEX_BASE_URL') || `https://${vertexHost(region)}/v1`,
  );
  const keyFile = read('GOOGLE_APPLICATION_CREDENTIALS');
  if (
    !PLACE.test(region) ||
    !PLACE.test(project) ||
    Object.keys(env).some(
      (name) => name.startsWith('VERTEX_REGION_') && read(name) !== '',
    ) ||
    !sameInProcess(
      READ_FROM_PROCESS.google.filter(
        (name) => !keyFile || name === 'CLOUDSDK_CONFIG',
      ),
    ) ||
    !upstreamUrl
  )
    return null;
  return {
    service,
    region,
    project,
    upstreamUrl,
    headers,
    sideModels,
    credential: { kind: 'google', ...(keyFile && { keyFile }) },
  };
}

const RUNS_A_COMMAND = [
  'apiKeyHelper',
  'customHeadersHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'gcpAuthRefresh',
] as const;
const NAMES_A_CLOUD =
  /^(?:ANTHROPIC|AWS|CLOUD_ML|CLOUDSDK|GOOGLE|VERTEX)_|^CLAUDE_CODE_(?:SKIP|USE)_|^(?:HOME|USERPROFILE|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN)$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isAbsent = (error: unknown): boolean =>
  isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');

const mayExist = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    (error: unknown) => !isAbsent(error),
  );

const mayHoldFiles = (folder: string): Promise<boolean> =>
  readdir(folder).then(
    (names) => names.length > 0,
    (error: unknown) => !isAbsent(error),
  );

function changesCloudSetUp(file: string): Promise<boolean> {
  if (!file.endsWith('.json')) return mayExist(file);
  return claudeSettingsMay(file, (settings) => {
    const { env = {} } = settings;
    return (
      RUNS_A_COMMAND.some((name) => name in settings) ||
      !isRecord(env) ||
      Object.keys(env).some((name) => NAMES_A_CLOUD.test(name))
    );
  });
}

export async function claudeSettingsChangeCloud(
  env: Environment,
  cwd: string | undefined,
  managed = hostClaudeManagedSettings(),
): Promise<boolean> {
  try {
    const home =
      claudeChildHome(env, hostOperatingSystem() === 'win32') ?? homedir();
    const configured = env.CLAUDE_CONFIG_DIR;
    const folder = configured ?? join(home, '.claude');
    if (
      [home, folder].some(
        (place) => !isAbsolute(place) || place !== place.trim(),
      )
    )
      return true;
    const files = new Set([
      ...managed.files,
      join(folder, 'settings.json'),
      join(folder, '.config.json'),
      join(configured ?? home, '.claude.json'),
      ...(cwd ? await claudeProjectSettingsFiles(cwd, true) : []),
    ]);
    const checked = await Promise.all([
      mayHoldFiles(managed.folder),
      ...Array.from(files, changesCloudSetUp),
    ]);
    return checked.includes(true);
  } catch {
    return true;
  }
}

const cloudSigners = (): typeof CloudSigners =>
  createRequire(__filename)(
    join(__dirname, 'cloud-signers'),
  ) as typeof CloudSigners;

function signerOf({ region, credential }: CloudClaude): GatewayRequestSigner {
  if (credential.kind === 'google')
    return cloudSigners().googleSigner(credential.keyFile);
  if (credential.kind !== 'bearer')
    return cloudSigners().awsSigner(region, credential.access);
  return ({ headers }) => {
    const signed = new Headers(headers);
    signed.set('authorization', `Bearer ${credential.token}`);
    return Promise.resolve(signed);
  };
}

function pathsOf({
  service,
  project,
  region,
}: CloudClaude): (path: string) => boolean {
  if (service === 'bedrock')
    return (path) =>
      /^\/model\/[^/]+\/(?:invoke|invoke-with-response-stream|count-tokens)$/.test(
        path,
      );
  const models = `/projects/${project ?? ''}/locations/${region}/publishers/anthropic/models/`;
  return (path) =>
    path.startsWith(models) &&
    /^[^/]+:(?:rawPredict|streamRawPredict)$/.test(path.slice(models.length));
}

const NO_OTHER_PAYER = {
  ANTHROPIC_API_KEY: '',
  ANTHROPIC_AUTH_TOKEN: '',
  CLAUDE_CODE_OAUTH_TOKEN: '',
  AWS_BEARER_TOKEN_BEDROCK: '',
} as const;

const variablesOf = (
  { service, region, project = '', sideModels }: CloudClaude,
  baseUrl: string,
): Record<string, string> => ({
  ...sideModels,
  ...NO_OTHER_PAYER,
  ...(service === 'bedrock'
    ? {
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_VERTEX: '',
        CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
        ANTHROPIC_BEDROCK_BASE_URL: baseUrl,
        AWS_REGION: region,
      }
    : {
        CLAUDE_CODE_USE_VERTEX: '1',
        CLAUDE_CODE_USE_BEDROCK: '',
        CLAUDE_CODE_SKIP_VERTEX_AUTH: '1',
        ANTHROPIC_VERTEX_BASE_URL: baseUrl,
        ANTHROPIC_VERTEX_PROJECT_ID: project,
        CLOUD_ML_REGION: region,
      }),
});

const identityOf = (cloud: CloudClaude): string =>
  createHash('sha256').update(JSON.stringify(cloud)).digest('hex');

export async function leaseCloudClaude(
  readEnvironment: () => Environment,
  broker: OwnKeyBroker,
  signal: AbortSignal,
): Promise<OwnKeyRouteLease | null> {
  const cloud = readCloudClaude(readEnvironment());
  if (!cloud) return null;
  const identity = identityOf(cloud);
  const sessionId = `ephemeral:cloud-payer:${randomUUID()}`;
  let signer: GatewayRequestSigner | undefined;
  const { baseUrl } = await broker.registerRoute({
    sessionId,
    upstreamUrl: cloud.upstreamUrl,
    allowedPaths: [],
    allowsPath: pathsOf(cloud),
    allowedQueries: [],
    forwardHeaders: CLAUDE_BROKER_FORWARD_HEADERS,
    forwardCanopyHeaders: false,
    extraHeaders: cloud.headers,
    unlimitedRequestBody: true,
    apiKeyHeader: false,
    refuseRedirects: true,
    resolveToken: () => {
      const now = readCloudClaude(readEnvironment());
      return Promise.resolve(
        now && identityOf(now) === identity ? LOOPBACK_BROKER_AUTH_TOKEN : null,
      );
    },
    signRequest: async (request) => (signer ??= signerOf(cloud))(request),
  });
  const release = holdRoute(broker, sessionId, signal);
  return { envOverride: variablesOf(cloud, baseUrl), payer: identity, release };
}
