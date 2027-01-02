import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { unescape as decoded } from 'node:querystring';
import { isDeepStrictEqual } from 'node:util';
import {
  decodeJiraConnections,
  jiraRedactionForms,
} from '@canopy/protocol/canopy-core';
import {
  CREDENTIAL_HEADER_NAMES,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from '@canopy/protocol/secret-redaction';
import type { McpServerData } from '@canopy/protocol/mcp-servers';
import type { VaultRepository } from '../../vault/contracts';
import type { McpServerDiskRepository } from '../catalog/mcp-server-repository';
import { mcpServerStoredSecretSlotsLazy } from '../catalog/mcp-server-security';
import { decodeCloudAccountDocument } from '../cloud-account/custody';
import {
  liveMcpOAuthTokenRecord,
  parseMcpOAuthTokenDocument,
} from '../mcp-oauth/token-document';
import { isMissingPathError, realPathOrMissing } from '../path-safety';
import { decodeAccountProxyKeys } from './account-proxy-keys';
import { CopilotVaultGrantSchema } from './copilot-grant-contracts';
import type { DaemonVault } from './daemon-vault';
import type { DaemonVaultFamily } from './families';
import type { LegacySecretSource } from './legacy-secret-report';
import { parseLocalModelGatewayDocument } from './local-model-gateway-document';
import {
  decodeMcpServerSecretsDocument,
  type McpServerSecretsDocument,
} from './mcp-server-secrets-document';
import { parseModelGatewayDocument } from './model-gateway-document';
import { resolveDaemonVaultFolder } from './paths';
import { VAULT_STORE_FILE } from './repository/store';
import {
  decodeUserEnvironmentDocument,
  userEnvironmentSecretValues,
} from './user-environment-document';

export interface SavedSecretValues {
  paths(): readonly string[];
  values(signal: AbortSignal): Promise<ReadonlyMap<string, string>>;
}

const unreadable = (): Error => new Error('Saved secrets unavailable.');

const NAMED_MCP_SLOT =
  /(?:^|:)(?:definition\/headers|config\/[^/]+\/(?:envVars|extraHeaders))\/(.+)$/s;
export const MORE_CREDENTIAL_NAMES =
  '(?:api|access|secret|private|encryption|auth)[ _-]?keys?|(?<!(?:max|total|input|output|prompt|completion|thinking|budget)[ _-]?)tokens(?![_-]per)|secrets|passwords|pass[ _-]?phrase|credentials?|passcode';
const WHOLE_CREDENTIAL_NAMES =
  '(?:^|[_-])(?:(?:pass|pat)\\d*(?=$|[_-])|pin\\d*$)|^key$';
const CREDENTIAL = `(?:${SECRET_ASSIGNMENT_KEYS_SOURCE}|${CREDENTIAL_HEADER_NAMES.join('|')}|${MORE_CREDENTIAL_NAMES}|${WHOLE_CREDENTIAL_NAMES})(?![a-z])`;
const CREDENTIAL_NAME = new RegExp(CREDENTIAL, 'im');
const SETTING_NAME = new RegExp(
  `^no[_-]?${CREDENTIAL}|[_-](?:limit|length|size|count|ttl|timeout|expiry|expires|enabled|disabled|required|mode|type|format|version)$`,
  'i',
);
const RANDOM_PART = '[a-z0-9-]{25}|(?:[a-z0-9]*-)*(?=[a-z]*\\d)[a-z0-9]{8}';
const HOST_PARTS = `(?:(?!${RANDOM_PART})[a-z0-9-]+\\.)`;
const HOST = `(?:https?://${HOST_PARTS}*|${HOST_PARTS}+)[a-z]{2,24}(?::\\d{1,5})?/?`;
const WORDS = '(?=.{1,32}$)[a-z]+(?:[ _-][a-z]+)?';
const ORDINARY = new RegExp(
  `^(?=.{0,300}$)(?:.{0,5}|localhost:\\d{1,5}|${HOST}|${WORDS})$`,
  's',
);
const ORDINARY_PART =
  /^(?:(?:[A-Z]{1,15}|[A-Z]?[a-z]{1,24}(?:[A-Z][a-z]{2,24})*[A-Z]{0,3})?\d{0,3}|\d{4}|[A-Za-z\d]{1,3})$/;
const BETWEEN_PIECES = /[\s/\\@:,;=&?#|"'`()[\]{}<>*]+/;
const SCHEME = '(?:(?:basic|bearer|token|digest|api-?key)\\s+)';
const KNOWN_SCHEME = new RegExp(`^${SCHEME}"?([^\\s"]+)"?$`, 'i');
const KNOWN_PREFIX = new RegExp(`^${SCHEME}`, 'i');
const ANY_PREFIX = /^[\w-]+\s+/;
const NAMED =
  /(?<![\w.-])(?:(?!key["'\s:])([\w.-]+)["'\]]*[\t ]*[=:][\t ]*|(--?\w[\w.-]*)(?:("\s*,\s*")|[\t ]+|(\n))(?=\S)(?!--|-\w(?![^\s"])))(?=([^]{0,500}))/gi;
const JSON_NAME_FIELD = /["']name["']\s*:\s*["']([\w.-]+)/i;
const WINDOWS_LINE = /\r\n/g;
const NEXT_LINE = /\n(?![\t ]|- )/;
const JSON_END = /"\s*[,\]]/;
const BLOCK = /^(?:[|>][-+\d]?[\t ]*(?=\n))?\s+/;
const LEAD = /^(?:[\s[]|- )*(?:(["'])(?=[^]*?\1))?/;
const OPENING = /^[>{(`]+\s*["']?/;
const NAME_END = '(?::[\\t ]*|=(?![="\'\\])}]*(?:[,;&\\s]|$)))';
const LABEL = new RegExp(`^[\\w.@-]+${NAME_END}`);
const JSON_NAME = `(\\\\*["'])[\\w.-]+\\1\\s*:`;
const JSON_OBJECT = new RegExp(`^\\{\\s*${JSON_NAME}`);
const NEXT_JSON_NAME = `(?<!\\\\)\\\\*(["'])(?=[\\w.-]+(\\\\*)\\1\\s*:)(?<=\\2\\1)`;
const NEXT_NAME = new RegExp(
  `(?<!-)[\\s,;&]\\w[\\w.-]*\\s*[:=]|${NEXT_JSON_NAME}`,
);
const NEXT_PAIR = new RegExp(`;\\s*\\w[\\w.-]*=[^=,;\\s]|${NEXT_JSON_NAME}`);
const NEXT_WORD = /(?<![-,;\s])\s(?!\s*- )/;
const ENTRY = /,\s*|;(?!\s)|\n\s*- /g;
const EXACT_ENTRY = /[,;]\s*/g;
const NEW_LINE = new RegExp(
  `\\n[\\t ]*(?=(?:- )?[^\\s,;]+[\\t ]*(?:[,;\\n]|$))(?!\\[[\\w .-]+\\][\\t ]*(?:\\n|$)|(?:- )?[\\w.@-]+(?:${NAME_END}|=(?:""|'')[\\t ]*(?:[,;\\n]|$)))`,
  'g',
);
const AFTER = '&;,?#)}\\]|<>\\n"\'`';
const TO_END = new RegExp(
  `^(?:(?!${SCHEME})\\S{6,}?(?=[\\s${AFTER}])|.{6,}?(?=[${AFTER}]|$))`,
  'i',
);
const TO_LIST_END = /^.{6,}?(?=[\],;\n]|$)/;
const TO_QUOTE = /^.{6,}?(?=[\],;\n"']|$)/;
const IN_QUOTES = /^(["'])((?:\\.|(?!\1)[^\\])*)\1(?!\s*:)/;
const NO_VALUE = /^(?:\$(?:\w+|\{\w+\})|[^\p{L}\d]*)$/u;
const LOGIN =
  /(?<![\w+.-])([\w+.-]*):\/\/(?=([^\s/?#":]*)(?:@|:(?!\d{1,5}(?:[\s/?#"]|$))([^\n]{0,500})))/g;
const FIELD = /[?&#](?:[^\s=&#"']*=)?([^\s&#"']*)/g;
const JSON_ESCAPE = /\\(?:u[\da-fA-F]{4}|["\\/bfnrt])/g;
const STRUCTURE = '[\\s"\'`()[\\]{},;]*';
const NOTHING = new RegExp(
  `^${STRUCTURE}(?:(?:null|true|false|~|[|>][-+\\d]{0,2})${STRUCTURE})?$`,
  'i',
);
const SWITCH_WORD = /^[\s"'`()[\]{}]*(?:no|yes|on|off|none)[\s"'`()[\]{}]*$/i;
const TINY_WORD = /^(?:[A-Za-z\d]|[a-z]{2,3}|[A-Z][a-z]{1,2}|[A-Z]{2,3})$/;
const ESCAPE_CODE =
  '(?:[\\\\%=;}^]|&#)(?:[uUxX]?[\\da-fA-F]){0,20}[A-Za-z]?|`[0abefnrtv]';
const ESCAPE_SIGN =
  '\\\\[eE]|\\^\\[|[xX%=0{]1[bB][};]?|[\\\\cC#]0{0,2}(?:33|27);?';
const PLACEHOLDER = '%(?:\\d\\$)?[sd]|\\$\\d';
const TERMINAL_CODE = `(?:${ESCAPE_SIGN}|[xX%=0{]9[bB][};]?)[0-?]{0,40}[ -/]*[A-Za-z\\d]|\\[(?:(?:[0-?]|${PLACEHOLDER}){1,40}[ -/]*[A-Za-z]|!p|[A-HJ-MPSTXZfhlmnsu])|\\([0B]`;
const CODE_OR_FLAG = `(?:${ESCAPE_CODE}|${TERMINAL_CODE}|(?<![A-Za-z\\d]))(?:-[A-Za-z])?|(?:${ESCAPE_SIGN}|(?:ESC|[{$]esc)\\}?)\\\\?\\[.{0,40}`;
const WORD = 'word:';
const SHORT_NUMBER = new RegExp(`^${STRUCTURE}\\d{1,5}${STRUCTURE}$`);
const NUMBER_NAME =
  /(?:passw(?:or)?d|passcode|pwd|(?:^|[_-])(?:pin|pass))\d*$/im;
const FIRST_NUMBER = new RegExp(`^>?${STRUCTURE}(\\d{4,5})(?=[\\s${AFTER}]|$)`);
const isNoSwitch = (value: string): boolean => !SWITCH_WORD.test(value);
const isLong = ({ length }: string): boolean => length > 5;

function isOrdinary(value: string): boolean {
  const anyCase = /^https?:/i.test(value) || KNOWN_SCHEME.test(value);
  return ORDINARY.test(anyCase ? value.toLowerCase() : value);
}

function isOrdinaryPiece(piece: string): boolean {
  return piece.split(/^[$!~^]|[-_.]/).every((part) => ORDINARY_PART.test(part));
}

function listed(
  value: string,
  exact: boolean,
  scheme: RegExp,
): readonly string[] {
  const [lead = '', quote] = LEAD.exec(value) ?? [];
  const first = value.slice(lead.length);
  if (JSON_OBJECT.test(first)) return [];
  const labelled = exact || LABEL.test(first);
  const [own = ''] = value.split(labelled ? NEXT_PAIR : NEXT_NAME, 1);
  const [list = ''] = exact || quote ? [own] : own.split(NEXT_WORD, 1);
  const separators = [...list.matchAll(exact ? EXACT_ENTRY : ENTRY)];
  const lines = exact && /[,;]/.test(list) ? [...list.matchAll(NEW_LINE)] : [];
  const short = IN_QUOTES.exec(`${quote ?? ''}${first}`)?.[2] ?? '';
  return [...separators, ...lines]
    .map(({ 0: { length }, index }) => index + length)
    .filter((start) => start < list.length)
    .concat(0)
    .map((start) => value.slice(start, start + 500))
    .flatMap((entry) => {
      const [before = '', inQuotes] = LEAD.exec(entry) ?? [];
      const text = entry.slice(before.length);
      const end = exact ? TO_LIST_END : TO_END;
      const starts = [entry, text, text.replace(labelled ? LABEL : '', '')];
      return [
        ...new Set(
          starts
            .flatMap((one) => [one, one.replace(OPENING, '')])
            .flatMap((one) => [one, one.replace(scheme, '')]),
        ),
      ].map((one) => (inQuotes ? TO_QUOTE : end).exec(one)?.[0] ?? '');
    })
    .concat(NO_VALUE.test(short) ? '' : short);
}

function under(name: string, value: string, exact = true): readonly string[] {
  const last = name.replace(/^(?:.*\.)?-*/, '');
  const split = last.replace(/([a-z])(?=[A-Z])/g, '$1_');
  if (SETTING_NAME.test(split) || !CREDENTIAL_NAME.test(`${last}\n${split}`)) {
    const key = KNOWN_SCHEME.exec(value)?.[1] ?? '';
    return /^[a-z]{0,7}$/i.test(key) ? [] : [key];
  }
  const scheme = /authorization$/i.test(last) ? ANY_PREFIX : KNOWN_PREFIX;
  const number = NUMBER_NAME.test(`${last}\n${split}`)
    ? (FIRST_NUMBER.exec(value)?.[1] ?? '')
    : '';
  const [line = ''] = exact ? [value] : value.split('\n', 1);
  return [line, line.replace(scheme, ''), ...listed(value, exact, scheme)]
    .filter((one) => !SHORT_NUMBER.test(one))
    .concat(number);
}

function nameBeside(text: string, at: number): string {
  const start = text.slice(Math.max(0, at - 500), at);
  const [before = ''] = /[^{}]*$/.exec(start) ?? [];
  const [after = ''] = /^[^{}]*/.exec(text.slice(at, at + 500)) ?? [];
  return JSON_NAME_FIELD.exec(`${before}${after}`)?.[1] ?? '';
}

function named(text: string): readonly string[] {
  return [...text.matchAll(NAMED)].flatMap(
    ({ 1: assigned, 2: flag = '', 3: json, 4: line, 5: rest = '', index }) => {
      const [value = ''] = rest.split(json ? JSON_END : NEXT_LINE, 1);
      const start = value.replace(BLOCK, '');
      const name = assigned ?? flag;
      const beside = /^value$/i.test(name) ? nameBeside(text, index) : '';
      return [name, beside].flatMap((one) =>
        under(one, start, line !== undefined),
      );
    },
  );
}

function decodedForms(text: string): readonly string[] {
  if (!/[%\\]/.test(text)) return [text];
  const all = new Set([text]);
  for (const form of all)
    if (all.size < 10)
      all
        .add(decoded(form))
        .add(
          form.replace(JSON_ESCAPE, (one) => String(JSON.parse(`"${one}"`))),
        );
  return [...all];
}

function secretsInside(text: string): readonly string[] {
  return decodedForms(text).flatMap((one) => {
    const form = one.replace(WINDOWS_LINE, '\n');
    const logins = [...form.matchAll(LOGIN)].flatMap(
      ([, scheme, user = '', rest = '@']) => {
        const password = /^([^\s/?#"]*)@/.exec(rest)?.[1];
        const start = /^.{6,}?(?=@)/.exec(rest)?.[0] ?? '';
        const login = isOrdinary(user) ? '' : user;
        if (password === undefined) return start ? [login, start] : [];
        return [
          login,
          ...[password, start].filter((one) => ![user, scheme].includes(one)),
        ];
      },
    );
    const fields = [...form.matchAll(FIELD)]
      .map(([, value = '']) => value)
      .filter((value) => /[A-Z\d]/.test(value) && !isOrdinary(value));
    const pieces = `${form} ${form.replace(/\+/g, ' ')}`
      .split(BETWEEN_PIECES)
      .filter((piece) => isLong(piece) && !isOrdinaryPiece(piece));
    return [...named(form), ...logins, ...fields]
      .filter((value) => one === text || isLong(value))
      .flatMap((value) => [value, value.replace(/\+/g, ' ')])
      .flatMap(decodedForms)
      .concat(pieces)
      .filter(isNoSwitch);
  });
}

function mcpSecretValues(slot: string, saved: string): readonly string[] {
  const name = NAMED_MCP_SLOT.exec(slot)?.[1];
  const value = saved.trim();
  const own = name === undefined ? [value] : [];
  const inside = isOrdinary(value) ? [] : [value, ...secretsInside(value)];
  return [
    ...own,
    ...under(name ?? 'secret', value.replace(WINDOWS_LINE, '\n')),
    ...inside,
  ]
    .flatMap(decodedForms)
    .filter(isNoSwitch);
}

function mcpServerValues(server: McpServerData): readonly string[] {
  const { args = [], url, oauth } = server.definition;
  const shared = [url, oauth?.authorizationUrl, oauth?.tokenUrl, ...args];
  const extra = server.configs
    .filter(({ extraArgs }) => extraArgs.length > 0)
    .map(({ extraArgs }) => [...args.slice(-1), ...extraArgs]);
  const slots = [...mcpServerStoredSecretSlotsLazy(server)];
  return [
    ...slots.flatMap(({ slot, value }) => mcpSecretValues(slot, value)),
    ...[shared, ...extra].flatMap((all) => secretsInside(all.join('\n'))),
  ];
}

type SecretReader = (bytes: Uint8Array) => readonly string[];

function known<T>(document: T | null): T {
  if (document === null) throw unreadable();
  return document;
}

const text = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const whole: SecretReader = (bytes) => [text(bytes)];
const appKey: SecretReader = () => [];
const DEFAULT_NAMES = { overall: '', canopy: '', agent: '', pipeline: '' };

const SECRETS_IN: Readonly<Record<DaemonVaultFamily, SecretReader>> = {
  'github-pat': whole,
  'github-pat.owned': whole,
  'linear-token': whole,
  'linear-token.owned': whole,
  'user-environment-secrets': (bytes) => {
    const config = decodeUserEnvironmentDocument(bytes, '', DEFAULT_NAMES);
    return [...userEnvironmentSecretValues(config).values()];
  },
  'copilot-account': (bytes) => {
    const grant = CopilotVaultGrantSchema.parse(JSON.parse(text(bytes)));
    return [grant.accessToken, grant.refreshToken];
  },
  'cloud-account': (bytes) => {
    const { record } = known(decodeCloudAccountDocument(bytes));
    return record ? [record.apiKey] : [];
  },
  'mcp-server': (bytes) =>
    Object.values(decodeMcpServerSecretsDocument(bytes).servers)
      .flatMap((slots) => Object.entries(slots))
      .flatMap(([slot, { value }]) => mcpSecretValues(slot, value)),
  'mcp-oauth-tokens': (bytes) => {
    const { records } = parseMcpOAuthTokenDocument(JSON.parse(text(bytes)));
    return Object.values(records)
      .map(liveMcpOAuthTokenRecord)
      .flatMap((live) => [
        live?.accessToken ?? '',
        live?.refreshToken ?? '',
        ...secretsInside(
          [
            live?.upstreamUrl,
            live?.authorizationUrl,
            live?.tokenUrl,
            live?.resource,
          ].join('\n'),
        ),
      ]);
  },
  'model-gateway': (bytes) => {
    const { records } = known(parseModelGatewayDocument(text(bytes)));
    return Object.values(records).map(({ apiKey }) => apiKey);
  },
  'local-model-gateway': (bytes) => {
    const { credentials } = known(parseLocalModelGatewayDocument(text(bytes)));
    return Object.values(credentials).map(({ apiKey }) => apiKey);
  },
  'account-proxy-keys': (bytes) => {
    const all = [...decodeAccountProxyKeys(bytes).values()];
    return all.flatMap((keys) => [keys.managementKey, keys.clientKey ?? '']);
  },
  'jira-connections': (bytes) =>
    jiraRedactionForms(known(decodeJiraConnections(text(bytes)))),
  'remote-control-device-key': appKey,
  'remote-control-device-key.mirror': appKey,
  'remote-control-host-key': appKey,
  'workflow-vault-keys': appKey,
};
const MCP_FAMILIES = new Set<string>(['mcp-server', 'mcp-oauth-tokens']);

function savedValues(
  others: readonly string[],
  mcp: readonly string[],
): ReadonlyMap<string, string> {
  const words = new Set(mcp.filter((value) => TINY_WORD.test(value)));
  const anywhere = [...others, ...mcp.filter((value) => !words.has(value))];
  const all = [
    ...[...new Set(anywhere)].map((value) => ['saved:', value] as const),
    ...[...words].map((word) => [WORD, word] as const),
  ].filter(([, value]) => !NOTHING.test(value));
  return new Map(all.map(([place, value], at) => [`${place}${at}`, value]));
}

export function savedValuesToFind(saved: Iterable<readonly [string, string]>): {
  readonly anywhere: readonly string[];
  readonly words: RegExp | undefined;
} {
  const all = [...saved];
  const kept = (isWord: boolean): readonly string[] =>
    all
      .filter(([place]) => place.startsWith(WORD) === isWord)
      .map(([, value]) => value);
  const words = kept(true).join('|');
  return {
    anywhere: kept(false),
    words: words
      ? new RegExp(
          `(?=(?:${words})(?![A-Za-z\\d]))(?:(?<![A-Za-z\\d])|(?<=${CODE_OR_FLAG}))(?:${words})(?![A-Za-z\\d])`,
        )
      : undefined,
  };
}

export interface OldSecretFile
  extends
    Pick<LegacySecretSource, 'generation' | 'held'>,
    Partial<Pick<LegacySecretSource, 'slot'>> {
  readonly paths: readonly string[];
}

const UNTRACKED = new Set<LegacySecretSource['slot'] | undefined>([
  'copilot-account',
  'workflow-vault-keys',
]);
const READERS = new Map<string, SecretReader>(Object.entries(SECRETS_IN));

async function importedVersions(
  oldFiles: readonly OldSecretFile[],
): Promise<readonly (string | null)[]> {
  const versions = oldFiles.map(async ({ slot, generation, held }) => {
    if (UNTRACKED.has(slot)) return null;
    const version = await generation();
    if (version !== null && !(await held(version))) throw unreadable();
    return version;
  });
  await Promise.allSettled(versions);
  return Promise.all(versions);
}

export function createSavedSecretValues(options: {
  readonly vault: Pick<DaemonVault, 'repository' | 'status'>;
  readonly secureDataRoot: string;
  readonly oldFiles: () => readonly OldSecretFile[];
  readonly mcpServers: () =>
    | Pick<McpServerDiskRepository, 'storedServers'>
    | undefined;
}): SavedSecretValues {
  const { vault, secureDataRoot, oldFiles, mcpServers } = options;
  const store = join(
    resolveDaemonVaultFolder(secureDataRoot),
    VAULT_STORE_FILE,
  );
  async function neverUsed(): Promise<boolean> {
    if (vault.status().initialized === false) return true;
    const folder = await realPathOrMissing(
      resolveDaemonVaultFolder(secureDataRoot),
    );
    return access(folder).then(() => false, isMissingPathError);
  }
  async function secretsIn(
    repository: VaultRepository,
    signal: AbortSignal,
  ): Promise<{
    others: readonly string[];
    mcp: readonly string[];
    held?: McpServerSecretsDocument;
  }> {
    const others: (readonly string[])[] = [];
    const mcp: (readonly string[])[] = [];
    let held: McpServerSecretsDocument | undefined;
    for (const { ref, family } of await repository.list()) {
      const reader = known(READERS.get(family) ?? null);
      if (reader === appKey) continue;
      signal.throwIfAborted();
      const read = await repository.get(ref);
      if (read.kind !== 'available') throw unreadable();
      try {
        (MCP_FAMILIES.has(family) ? mcp : others).push(reader(read.material));
        if (family === 'mcp-server')
          held = decodeMcpServerSecretsDocument(read.material);
      } catch {
        throw unreadable();
      } finally {
        read.material.fill(0);
      }
    }
    return { others: others.flat(), mcp: mcp.flat(), held };
  }
  return {
    paths: () => [
      store,
      `${store}-wal`,
      ...oldFiles().flatMap(({ paths }) => paths),
    ],
    async values(signal): Promise<ReadonlyMap<string, string>> {
      signal.throwIfAborted();
      const imported = await importedVersions(oldFiles());
      signal.throwIfAborted();
      const files = mcpServers();
      if (!files) throw unreadable();
      const before = await files.storedServers();
      signal.throwIfAborted();
      const [opened] = await Promise.allSettled([vault.repository()]);
      if (opened.status === 'rejected' && !(await neverUsed()))
        throw opened.reason;
      const { others, mcp, held } =
        opened.status === 'fulfilled'
          ? await secretsIn(opened.value, signal)
          : { others: [], mcp: [], held: undefined };
      signal.throwIfAborted();
      const servers = before(held);
      const after = await files.storedServers();
      signal.throwIfAborted();
      const now = [await importedVersions(oldFiles()), after(held)];
      signal.throwIfAborted();
      if (!isDeepStrictEqual([imported, servers], now)) throw unreadable();
      return savedValues(others, [...mcp, ...servers.flatMap(mcpServerValues)]);
    },
  };
}

export function savedSecretsIn(
  family: string,
  document: Uint8Array,
): readonly string[] {
  const values = known(READERS.get(family) ?? null)(document);
  return values.filter((value) => !NOTHING.test(value));
}
