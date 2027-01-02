import { gitRemoteEndpoint } from '@canopy/protocol/canopy-core';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

type Projection = (value: unknown) => unknown;

interface ChannelProjection {
  readonly fields: readonly string[];
  readonly result?: Projection;
  readonly push?: Projection;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function controllerRemoteUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.trim() !== '' && controllerCredentialFreeUrl(value) === '')
    return undefined;
  const endpoint = gitRemoteEndpoint(value.trim());
  return endpoint.kind === 'network'
    ? controllerCredentialFreeUrl(endpoint.url)
    : undefined;
}

export const CONTROLLER_SAFE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'ref',
  'branch',
  'tag',
  'tab',
  'view',
  'page',
  'lang',
  'locale',
]);

const SCHEME_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):([/\\]*)/;
const SPECIAL_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'ws',
  'wss',
  'ftp',
  'file',
]);
const SPECIAL_AUTHORITY_END = /[/\\?#]/;
const AUTHORITY_END = /[/?#]/;
const SCHEMELESS_AUTHORITY_PREFIX = /^[/\\]{2,}/;
const BRACKETED_IPV6_HOST = /^\[[\da-f:.]+(?:%25[\w.~-]+)?\]$/i;
const PLAIN_HOST = /^[A-Za-z0-9._~%-]*$/;
const NAME_AND_PORT = /^[A-Za-z0-9._~%-]*:\d+$/;

function urlStandardInput(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end -= 1;
  let input = '';
  for (const character of value.slice(start, end))
    if (character !== '\t' && character !== '\n' && character !== '\r')
      input += character;
  return input;
}

function authorityPrefix(
  value: string,
): { prefix: string; endsAuthority: RegExp } | undefined {
  const match = SCHEME_PREFIX.exec(value);
  if (!match) {
    const schemeless = SCHEMELESS_AUTHORITY_PREFIX.exec(value);
    return schemeless
      ? { prefix: schemeless[0], endsAuthority: AUTHORITY_END }
      : undefined;
  }
  const [prefix, name = '', separators = ''] = match;
  const special = SPECIAL_SCHEMES.has(name.toLowerCase());
  if (separators.length < 2 && !special) return undefined;
  return {
    prefix,
    endsAuthority: special ? SPECIAL_AUTHORITY_END : AUTHORITY_END,
  };
}

const CONTROLLER_OAUTH_REQUEST_PARAMS: ReadonlySet<string> = new Set([
  'access_type',
  'client_id',
  'code_challenge',
  'code_challenge_method',
  'prompt',
  'redirect_uri',
  'resource',
  'response_type',
  'scope',
  'state',
]);

function isSafeQueryPair(
  pair: string,
  safe: ReadonlySet<string> = CONTROLLER_SAFE_QUERY_PARAMS,
): boolean {
  const separator = pair.indexOf('=');
  const name = separator === -1 ? pair : pair.slice(0, separator);
  try {
    return safe.has(decodeURIComponent(name.replace(/\+/g, ' ')));
  } catch {
    return false;
  }
}

function isCutShortUserinfo(authority: string): boolean {
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  if (BRACKETED_IPV6_HOST.test(host)) return false;
  const colon = host.lastIndexOf(':');
  if (colon === -1) return false;
  const name = host.slice(0, colon);
  return !(
    /^\d*$/.test(host.slice(colon + 1)) &&
    (PLAIN_HOST.test(name) || BRACKETED_IPV6_HOST.test(name))
  );
}

export function controllerCredentialFreeUrl(value: string): string {
  return credentialFreeUrl(value, CONTROLLER_SAFE_QUERY_PARAMS);
}

export function controllerOAuthRequestUrl(value: string): string {
  return credentialFreeUrl(value, CONTROLLER_OAUTH_REQUEST_PARAMS);
}

function credentialFreeUrl(value: string, safe: ReadonlySet<string>): string {
  const parts = urlParts(value);
  if (parts === undefined) return value;
  if (
    parts.cutShort &&
    [parts.hostAndPath, parts.query, parts.fragment].some((part) =>
      part.includes('@'),
    )
  )
    return '';
  const kept = parts.query
    .split('&')
    .filter((pair) => pair !== '' && isSafeQueryPair(pair, safe));
  return `${parts.prefix}${parts.hostAndPath}${kept.length > 0 ? `?${kept.join('&')}` : ''}`;
}

interface UrlParts {
  readonly prefix: string;
  readonly userinfo: string;
  readonly hostAndPath: string;
  readonly query: string;
  readonly fragment: string;
  readonly cutShort: boolean;
}

function urlParts(value: string): UrlParts | undefined {
  const input = urlStandardInput(value);
  const url = authorityPrefix(input);
  if (url === undefined) return undefined;
  const afterScheme = input.slice(url.prefix.length);
  const curlEnd = afterScheme.search(AUTHORITY_END);
  const curlAuthority =
    curlEnd === -1 ? afterScheme : afterScheme.slice(0, curlEnd);
  const endsAuthority =
    curlAuthority.includes('@') ||
    (curlEnd !== -1 && isCutShortUserinfo(curlAuthority))
      ? AUTHORITY_END
      : url.endsAuthority;
  const authorityEnd = afterScheme.search(endsAuthority);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  const cutShort = authorityEnd !== -1 && isCutShortUserinfo(authority);
  const standardEnd = afterScheme.search(url.endsAuthority);
  const standardCutShort =
    standardEnd !== -1 &&
    (isCutShortUserinfo(afterScheme.slice(0, standardEnd)) ||
      (afterScheme[standardEnd] === '\\' &&
        curlAuthority.slice(standardEnd).includes('@')));
  const nameOrPassword =
    authorityEnd !== -1 &&
    NAME_AND_PORT.test(authority.slice(authority.lastIndexOf('@') + 1)) &&
    afterScheme.slice(authorityEnd).includes('@');
  const userinfoEnd = cutShort
    ? afterScheme.indexOf('@', authorityEnd)
    : authority.lastIndexOf('@');
  const afterUserinfo = afterScheme.slice(userinfoEnd + 1);
  const hostEnd = afterUserinfo.search(endsAuthority);
  const remainder = cutShort
    ? afterUserinfo.slice(
        afterUserinfo
          .slice(0, hostEnd === -1 ? undefined : hostEnd)
          .lastIndexOf('@') + 1,
      )
    : afterUserinfo;
  const fragmentAt = remainder.indexOf('#');
  const beforeFragment =
    fragmentAt === -1 ? remainder : remainder.slice(0, fragmentAt);
  const queryAt = beforeFragment.indexOf('?');
  return {
    prefix: url.prefix,
    userinfo: afterScheme
      .slice(0, afterScheme.length - remainder.length)
      .replace(/@$/, ''),
    hostAndPath:
      queryAt === -1 ? beforeFragment : beforeFragment.slice(0, queryAt),
    query: queryAt === -1 ? '' : beforeFragment.slice(queryAt + 1),
    fragment: fragmentAt === -1 ? '' : remainder.slice(fragmentAt + 1),
    cutShort: cutShort || standardCutShort || nameOrPassword,
  };
}

export function controllerCredentialParts(value: string): string[] {
  const parts = urlParts(value);
  if (parts === undefined) return [];
  const colon = parts.userinfo.indexOf(':');
  const secrets = [
    parts.userinfo,
    colon === -1 ? parts.userinfo : parts.userinfo.slice(0, colon),
    colon === -1 ? '' : parts.userinfo.slice(colon + 1),
    ...parts.query
      .split('&')
      .filter((pair) => pair !== '' && !isSafeQueryPair(pair))
      .map((pair) => {
        const separator = pair.indexOf('=');
        return separator === -1 ? pair : pair.slice(separator + 1);
      }),
    parts.fragment,
  ];
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (secret === '') continue;
    forms.add(secret);
    for (const decoded of [
      percentDecoded(secret),
      percentDecoded(secret.replace(/\+/g, ' ')),
    ]) {
      forms.add(decoded);
      forms.add(encodeURIComponent(decoded));
    }
  }
  return [...forms];
}

function percentDecoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export type ControllerUrlMerge =
  | { readonly kind: 'carry'; readonly value: string }
  | { readonly kind: 'as-sent' }
  | { readonly kind: 'changed' };

export function mergeControllerUrl(
  sent: string,
  stored: readonly string[],
): ControllerUrlMerge {
  let storedCredential = false;
  for (const value of stored) {
    const free = controllerCredentialFreeUrl(value);
    if (sent === free)
      return free === value ? { kind: 'as-sent' } : { kind: 'carry', value };
    if (free !== value) storedCredential = true;
  }
  return storedCredential && controllerCredentialParts(sent).length === 0
    ? { kind: 'changed' }
    : { kind: 'as-sent' };
}

function partPattern(part: string): RegExp {
  return new RegExp(
    part
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(
        /%([0-9A-Fa-f])([0-9A-Fa-f])/g,
        (_escape, high: string, low: string) =>
          `%[${high.toLowerCase()}${high.toUpperCase()}][${low.toLowerCase()}${low.toUpperCase()}]`,
      ),
    'g',
  );
}

export function controllerCredentialFreeText(
  text: string,
  url: string,
): string {
  let redacted =
    url === ''
      ? text
      : text.split(url).join(controllerCredentialFreeGitUrl(url));
  for (const part of controllerCredentialParts(url).sort(
    (a, b) => b.length - a.length,
  ))
    redacted = redacted.replace(partPattern(part), '[redacted]');
  return redacted.replace(
    /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"<>]+/g,
    (found: string) => controllerCredentialFreeUrl(found),
  );
}

export function controllerCredentialFreeGitUrl(value: string): string {
  if (authorityPrefix(urlStandardInput(value)) !== undefined)
    return controllerCredentialFreeUrl(value);
  const endpoint = gitRemoteEndpoint(value.trim());
  return controllerCredentialFreeUrl(
    endpoint.kind === 'network' ? endpoint.url : value,
  );
}

function stripUrlFields(
  fields: ReadonlyMap<string, (url: string) => string>,
  valueFields: ReadonlySet<string>,
): Projection {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isRecord(value)) return value;
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const strip = fields.get(key);
      if (strip === undefined) copy[key] = walk(entry);
      else if (typeof entry === 'string') copy[key] = strip(entry);
      else if (Array.isArray(entry))
        copy[key] = entry.map((item: unknown) =>
          typeof item === 'string' ? strip(item) : walk(item),
        );
      else {
        const walked = walk(entry);
        copy[key] =
          valueFields.has(key) &&
          isRecord(entry) &&
          typeof entry.url === 'string' &&
          isRecord(walked)
            ? { ...walked, url: strip(entry.url) }
            : walked;
      }
    }
    return copy;
  };
  return (value) => {
    if (value === undefined) return value;
    const wire: unknown = JSON.parse(JSON.stringify(value));
    return walk(wire);
  };
}

function withOptionalRemoteUrl(record: unknown, field: string): unknown {
  if (!isRecord(record) || !(field in record)) return record;
  const { [field]: raw, ...rest } = record;
  const url = controllerRemoteUrl(raw);
  return url === undefined ? rest : { ...rest, [field]: url };
}

function mapArray(value: unknown, project: Projection): unknown {
  return Array.isArray(value) ? value.map(project) : value;
}

function withField(
  record: unknown,
  field: string,
  project: Projection,
): unknown {
  if (!isRecord(record) || !(field in record)) return record;
  return { ...record, [field]: project(record[field]) };
}

const optionalRemoteUrl =
  (field: string): Projection =>
  (record) =>
    withOptionalRemoteUrl(record, field);

const repoRemoteUrls: Projection = (repos) =>
  mapArray(repos, optionalRemoteUrl('remoteUrl'));

const cloneJobForController: Projection = (job) =>
  isRecord(job) && 'remoteUrl' in job ? { ...job, remoteUrl: '' } : job;

const cloneJobsForController: Projection = (jobs) =>
  mapArray(jobs, cloneJobForController);

const referenceRepoStatus: Projection = (status) =>
  withOptionalRemoteUrl(status, 'remoteUrl');

const OUT_ONLY_GIT_URL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  manifestUrl: [
    IPC_CHANNELS.projectsLoad,
    IPC_CHANNELS.projectsSave,
    IPC_CHANNELS.workspaceAddFromFolder,
    IPC_CHANNELS.workspaceAddFromRemote,
    IPC_CHANNELS.workspaceAddRepo,
    IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree,
    IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace,
    IPC_CHANNELS.workspaceCreate,
    IPC_CHANNELS.workspaceCreateNew,
    IPC_CHANNELS.workspaceCreateTemporaryWorktreeFromWorkspaces,
    IPC_CHANNELS.workspaceImportFromRepo,
    IPC_CHANNELS.workspacePromoteTemporary,
    IPC_CHANNELS.workspaceReadSettingsData,
    IPC_CHANNELS.workspaceSetPrivateMemory,
  ],
  sourceUrl: [
    IPC_CHANNELS.appAdvisorSettingsView,
    IPC_CHANNELS.pluginCatalogList,
    PLUGINS_CHANNELS.ADD,
    PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN,
    PLUGINS_CHANNELS.INSTALL_PLUGIN,
    PLUGINS_CHANNELS.LOAD,
    PLUGINS_CHANNELS.LOAD_CACHE_ONLY,
    PLUGINS_CHANNELS.PREPARE_CODEX_COMPATIBILITY,
    PLUGINS_CHANNELS.REFRESH,
    PLUGINS_CHANNELS.REMOVE,
    PLUGINS_CHANNELS.SET_CODEX_COMPAT_DISABLED,
    PLUGINS_CHANNELS.UPDATE,
  ],
};

const OUT_ONLY_URL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  url: [
    IPC_CHANNELS.appAdvisorSettingsView,
    MCP_SERVER_CHANNELS.LIST_DETECTED,
    IPC_CHANNELS.pluginCatalogList,
    PLUGINS_CHANNELS.ADD,
    PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN,
    PLUGINS_CHANNELS.INSTALL_PLUGIN,
    PLUGINS_CHANNELS.LOAD,
    PLUGINS_CHANNELS.LOAD_CACHE_ONLY,
    PLUGINS_CHANNELS.PREPARE_CODEX_COMPATIBILITY,
    PLUGINS_CHANNELS.REFRESH,
    PLUGINS_CHANNELS.REMOVE,
    PLUGINS_CHANNELS.SET_CODEX_COMPAT_DISABLED,
    PLUGINS_CHANNELS.UPDATE,
    IPC_CHANNELS.appAdvisorGetState,
    IPC_CHANNELS.botWorkRead,
    IPC_CHANNELS.botDecisionsList,
    IPC_CHANNELS.botDecisionsAnswer,
    IPC_CHANNELS.issueTrackerSearchIssues,
  ],
  displayUrl: [
    IPC_CHANNELS.resourceMonitorGetSnapshot,
    IPC_CHANNELS.resourceMonitorSnapshot,
  ],
  baseUrl: [IPC_CHANNELS.modelRegistryGet, IPC_CHANNELS.modelRegistryUpdated],
};

const OUT_ONLY_URL_VALUE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  externalSource: [
    IPC_CHANNELS.appAdvisorSettingsView,
    IPC_CHANNELS.pluginCatalogList,
    PLUGINS_CHANNELS.ADD,
    PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN,
    PLUGINS_CHANNELS.INSTALL_PLUGIN,
    PLUGINS_CHANNELS.LOAD,
    PLUGINS_CHANNELS.LOAD_CACHE_ONLY,
    PLUGINS_CHANNELS.PREPARE_CODEX_COMPATIBILITY,
    PLUGINS_CHANNELS.REFRESH,
    PLUGINS_CHANNELS.REMOVE,
    PLUGINS_CHANNELS.SET_CODEX_COMPAT_DISABLED,
    PLUGINS_CHANNELS.UPDATE,
  ],
};

function outOnlyStrips(): Map<string, Map<string, (url: string) => string>> {
  const byChannel = new Map<string, Map<string, (url: string) => string>>();
  const add = (
    fields: Readonly<Record<string, readonly string[]>>,
    strip: (url: string) => string,
  ): void => {
    for (const [field, channels] of Object.entries(fields))
      for (const channel of channels) {
        const strips =
          byChannel.get(channel) ?? new Map<string, (url: string) => string>();
        strips.set(field, strip);
        byChannel.set(channel, strips);
      }
  };
  add(OUT_ONLY_GIT_URL_FIELDS, controllerCredentialFreeGitUrl);
  add(OUT_ONLY_URL_FIELDS, controllerCredentialFreeUrl);
  add(OUT_ONLY_URL_VALUE_FIELDS, controllerCredentialFreeGitUrl);
  return byChannel;
}

function withOutOnlyFields(
  projections: Readonly<Record<string, ChannelProjection>>,
): Readonly<Record<string, ChannelProjection>> {
  const combined: Record<string, ChannelProjection> = { ...projections };
  for (const [channel, strips] of outOnlyStrips()) {
    const strip = stripUrlFields(
      strips,
      new Set(Object.keys(OUT_ONLY_URL_VALUE_FIELDS)),
    );
    const existing = combined[channel];
    const then =
      (first: Projection | undefined): Projection =>
      (value) =>
        strip(first ? first(value) : value);
    const urlFields = [...strips.keys()].filter(
      (field) => !(field in OUT_ONLY_URL_VALUE_FIELDS),
    );
    combined[channel] = {
      fields: [...new Set([...(existing?.fields ?? []), ...urlFields])],
      result: then(existing?.result),
      push: then(existing?.push),
    };
  }
  return Object.freeze(combined);
}

function wireCopy(value: unknown): unknown {
  if (value === undefined) return value;
  const wire: unknown = JSON.parse(JSON.stringify(value));
  return wire;
}

function withStringField(
  record: unknown,
  field: string,
  strip: (url: string) => string,
): unknown {
  if (!isRecord(record) || typeof record[field] !== 'string') return record;
  return { ...record, [field]: strip(record[field]) };
}

const startPagesForController: Projection = (value) => {
  const walk = (entry: unknown, key: string | undefined): unknown => {
    if (Array.isArray(entry)) return entry.map((item) => walk(item, undefined));
    if (!isRecord(entry)) return entry;
    if (key === 'startPage' && entry.kind === 'url')
      return withStringField(entry, 'url', controllerCredentialFreeUrl);
    const copy: Record<string, unknown> = {};
    for (const [name, child] of Object.entries(entry))
      copy[name] = walk(child, name);
    return copy;
  };
  return walk(wireCopy(value), undefined);
};

const mcpServerFileForController: Projection = (file) =>
  withField(wireCopy(file), 'server', (server) =>
    withField(server, 'definition', (definition) =>
      withField(
        withStringField(definition, 'url', controllerCredentialFreeUrl),
        'oauth',
        (oauth) =>
          withStringField(
            withStringField(
              oauth,
              'authorizationUrl',
              controllerCredentialFreeUrl,
            ),
            'tokenUrl',
            controllerCredentialFreeUrl,
          ),
      ),
    ),
  );

const START_PAGE_CHANNELS: readonly string[] = [
  IPC_CHANNELS.chatProjectBlueprintsList,
  IPC_CHANNELS.chatProjectBlueprintsRefresh,
  IPC_CHANNELS.chatProjectCreate,
  IPC_CHANNELS.chatProjectCreateFromTemplate,
  IPC_CHANNELS.chatProjectList,
  IPC_CHANNELS.chatProjectTemplateBuild,
  IPC_CHANNELS.projectsLoad,
  IPC_CHANNELS.projectsSave,
  IPC_CHANNELS.startPageResolve,
  IPC_CHANNELS.workspaceAddFromFolder,
  IPC_CHANNELS.workspaceAddFromRemote,
  IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree,
  IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace,
  IPC_CHANNELS.workspaceCreate,
  IPC_CHANNELS.workspaceCreateNew,
  IPC_CHANNELS.workspaceCreateTemporaryWorktreeFromWorkspaces,
  IPC_CHANNELS.workspaceImportFromRepo,
  IPC_CHANNELS.workspacePromoteTemporary,
  IPC_CHANNELS.workspaceReadSettingsData,
  IPC_CHANNELS.workspaceSetPrivateMemory,
];

const SENT_BACK_PROJECTIONS: Readonly<Record<string, ChannelProjection>> = {
  ...Object.fromEntries(
    START_PAGE_CHANNELS.map((channel): [string, ChannelProjection] => [
      channel,
      { fields: ['url'], result: startPagesForController },
    ]),
  ),
  [MCP_SERVER_CHANNELS.LOAD_SERVER]: {
    fields: ['authorizationUrl', 'tokenUrl', 'url'],
    result: mcpServerFileForController,
  },
  [MCP_SERVER_CHANNELS.SAVE_SERVER]: {
    fields: ['authorizationUrl', 'tokenUrl', 'url'],
    result: mcpServerFileForController,
  },
  [MCP_SERVER_CHANNELS.START_ACCOUNT]: {
    fields: ['authorizationUrl'],
    result: (response: unknown): unknown =>
      withStringField(
        wireCopy(response),
        'authorizationUrl',
        controllerOAuthRequestUrl,
      ),
  },
};

export const CONTROLLER_SENT_BACK_URL_CHANNELS: readonly string[] = Object.keys(
  SENT_BACK_PROJECTIONS,
);

function withSentBackFields(
  projections: Readonly<Record<string, ChannelProjection>>,
): Readonly<Record<string, ChannelProjection>> {
  const combined: Record<string, ChannelProjection> = { ...projections };
  for (const [channel, sentBack] of Object.entries(SENT_BACK_PROJECTIONS)) {
    const existing = combined[channel];
    const strip = sentBack.result;
    const first = existing?.result;
    combined[channel] = {
      fields: [...new Set([...(existing?.fields ?? []), ...sentBack.fields])],
      result:
        strip && first
          ? (value: unknown): unknown => strip(first(value))
          : (strip ?? first),
      ...(existing?.push ? { push: existing.push } : {}),
    };
  }
  return Object.freeze(combined);
}

const localRepoSelection: ChannelProjection = {
  fields: ['url'],
  result: (value) =>
    withField(value, 'origin', (origin) => {
      if (!isRecord(origin) || !('url' in origin)) return origin;
      const url = controllerRemoteUrl(origin.url);
      return url ? { kind: 'network', url } : null;
    }),
};

export const CONTROLLER_REMOTE_URL_PROJECTIONS: Readonly<
  Record<string, ChannelProjection>
> = withSentBackFields(
  withOutOnlyFields({
    [IPC_CHANNELS.repoAddLocal]: localRepoSelection,
    [IPC_CHANNELS.repoBrowse]: localRepoSelection,
    [IPC_CHANNELS.repoGetRemoteUrl]: {
      fields: ['remoteUrl'],
      result: (value: unknown): unknown =>
        isRecord(value) && 'remoteUrl' in value
          ? {
              ...value,
              remoteUrl: controllerRemoteUrl(value.remoteUrl) ?? null,
            }
          : value,
    },
    [IPC_CHANNELS.workspaceReferenceRepoStatusEvent]: {
      fields: ['remoteUrl'],
      push: (event: unknown): unknown =>
        withField(event, 'status', referenceRepoStatus),
    },
    [IPC_CHANNELS.workspaceReadSettingsData]: {
      fields: ['remoteUrl'],
      result: (data: unknown): unknown =>
        withField(data, 'referenceRepoStatus', referenceRepoStatus),
    },
    [IPC_CHANNELS.cloneJobsList]: {
      fields: ['remoteUrl'],
      result: cloneJobsForController,
    },
    [IPC_CHANNELS.cloneJobsChanged]: {
      fields: ['remoteUrl'],
      push: cloneJobsForController,
    },
    [IPC_CHANNELS.chatSessionCloudExportList]: {
      fields: ['remoteUrl'],
      result: (list: unknown): unknown =>
        withField(list, 'data', (data) =>
          mapArray(data, (summary) =>
            withField(summary, 'repos', repoRemoteUrls),
          ),
        ),
    },
    [IPC_CHANNELS.chatSessionImportInspect]: {
      fields: ['remoteUrl'],
      result: (inspection: unknown): unknown => {
        const manifest = withField(inspection, 'manifestSummary', (summary) =>
          withField(summary, 'repos', repoRemoteUrls),
        );
        const workspace = withField(manifest, 'workspaceSummary', (summary) =>
          withField(summary, 'repos', repoRemoteUrls),
        );
        return withField(workspace, 'missingRepos', repoRemoteUrls);
      },
    },
  }),
);

export function projectControllerResult(
  channel: string,
  value: unknown,
): unknown {
  const project = CONTROLLER_REMOTE_URL_PROJECTIONS[channel]?.result;
  return project ? project(value) : value;
}

export function projectControllerPush(
  channel: string,
  args: readonly unknown[],
): unknown[] {
  const project = CONTROLLER_REMOTE_URL_PROJECTIONS[channel]?.push;
  if (!project || args.length === 0) return [...args];
  const [first, ...rest] = args;
  return [project(first), ...rest];
}
