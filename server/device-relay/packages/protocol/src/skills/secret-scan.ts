import {
  asWrittenThenSpaced,
  displayableLabel,
  ESCAPES_AS_WRITTEN,
  findSecretMaterialRule,
  type EscapeReadingOptions,
  type SecretMaterialRule,
} from '../capability-files';
import { SECRET_ASSIGNMENT_KEYS_SOURCE } from '../secret-redaction';
import { WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER } from '../workspace-templates';
import {
  credentialPathSegment,
  findSharedTextCredentialRule,
  sharedContainerCredentialErrorField,
  sharedContainerCredentialErrorNextStep,
  isSharedContainerDefinitionKind,
  neutralizePlaceholderAssignment,
  parseSharedContainerDefinitionDocument,
  sharedTextLabelCheck,
  SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH,
  type SharedTextCredentialRule,
} from '../shared-containers/capability-definitions';

export const SHARED_SKILL_SECRET_DETECTED_CODE =
  'collection_skill_secret_detected';

export interface SharedSkillFile {
  readonly path: string;
  readonly text: string;
}

export interface SharedSkillSecretFinding {
  readonly skillName: string;
  readonly file: string;
  readonly rule: SharedTextCredentialRule;
  readonly nameRule?: SharedTextCredentialRule;
}

const SKILL_NAME_FINDING_FILE = '[skill name]';

export function scanSharedSkillForSecrets(
  skill: {
    readonly skillName: string;
    readonly files: readonly SharedSkillFile[];
  },
  options: EscapeReadingOptions = {},
): SharedSkillSecretFinding | null {
  return asWrittenThenSpaced(options, (read) => {
    const nameRule = findSharedTextCredentialRule(
      read(skill.skillName),
      ESCAPES_AS_WRITTEN,
    );
    const named = {
      skillName: displayableLabel(
        skill.skillName,
        '[redacted name]',
        sharedTextLabelCheck,
      ),
      ...(nameRule === null ? {} : { nameRule }),
    };
    for (const file of skill.files) {
      const rule = findSharedTextCredentialRule(
        read(file.text),
        ESCAPES_AS_WRITTEN,
      );
      if (rule !== null)
        return {
          ...named,
          file: displayableLabel(
            file.path,
            '[redacted path]',
            sharedTextLabelCheck,
          ),
          rule,
        };
    }
    return nameRule === null
      ? null
      : { ...named, file: SKILL_NAME_FINDING_FILE, rule: nameRule };
  });
}

export const DEFINITION_CREDENTIAL_RULE = 'shared_container_credential';

export type SecretRuleId =
  | SharedTextCredentialRule
  | typeof DEFINITION_CREDENTIAL_RULE;

const RULE_LABELS: Readonly<Record<SecretRuleId, string>> = {
  private_key: 'a private key',
  jwt: 'a signed token',
  github_token: 'a GitHub token',
  slack_token: 'a Slack token',
  npm_token: 'an npm token',
  aws_access_key: 'an AWS access key',
  api_key_prefix: 'an API key',
  auth_header: 'an authorization header',
  bearer_token: 'a bearer token',
  credential_assignment: 'a credential value',
  env_assignment: 'a credential variable',
  url_credentials: 'a password in a URL',
  shared_container_credential: 'a credential in a definition field',
};

export function sharedSkillSecretRuleLabel(rule: SecretRuleId): string {
  return RULE_LABELS[rule];
}

function secretNextStep(rule: SecretRuleId): string {
  return rule === 'auth_header'
    ? 'Remove the header line, or say which header to send without writing its value'
    : 'Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}';
}

export function sharedSkillSecretMessage(
  finding: SharedSkillSecretFinding,
): string {
  if (finding.nameRule !== undefined)
    return `This skill's name looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.nameRule)}). Rename the skill, then share again.`;
  return `The skill "${finding.skillName}" looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.rule)} in ${finding.file}). ${secretNextStep(finding.rule)}, then share again.`;
}

export function collectionSkillSecretMessage(
  finding: SharedSkillSecretFinding,
): string {
  if (finding.nameRule !== undefined)
    return `One of this collection's skills has a name that looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.nameRule)}). Rename it, then share again.`;
  return sharedSkillSecretMessage(finding);
}

export function packagedSkillSecretMessage(
  finding: SharedSkillSecretFinding,
): string {
  if (finding.nameRule !== undefined)
    return `A skill it uses has a name that looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.nameRule)}). Rename that skill, then share again.`;
  return sharedSkillSecretMessage(finding);
}

export function pluginSecretMessage(finding: SharedSkillSecretFinding): string {
  if (finding.nameRule !== undefined)
    return `This plugin's name looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.nameRule)}). Rename the plugin, then share again.`;
  return `The plugin "${finding.skillName}" looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.rule)} in ${finding.file}). ${secretNextStep(finding.rule)}, then share again.`;
}

export interface PackageFileOwner {
  readonly kind:
    | 'skill'
    | 'plugin'
    | 'asset'
    | 'pipeline'
    | 'child pipeline'
    | 'pipeline action';
  readonly name: string;
  readonly within?: string;
}

const ownerPhrase = (owner: PackageFileOwner): string =>
  `${owner.kind} "${owner.name}"${owner.within === undefined ? '' : ` in "${owner.within}"`}`;

export function packageFileSecretMessage(
  owner: PackageFileOwner,
  file: string,
  rule: SharedSkillSecretFinding['rule'],
): string {
  const finding = { skillName: owner.name, file, rule };
  if (owner.kind === 'skill') return sharedSkillSecretMessage(finding);
  if (owner.kind === 'plugin') return pluginSecretMessage(finding);
  return `The ${ownerPhrase(owner)} looks like it contains a secret (${sharedSkillSecretRuleLabel(rule)} in ${file}). ${secretNextStep(rule)}, then share again.`;
}

export function packageFileNameSecretMessage(
  owner: PackageFileOwner,
  rule: SecretRuleId,
): string {
  return `A file in the ${owner.kind} "${owner.name}" has a name that looks like it contains a secret (${sharedSkillSecretRuleLabel(rule)}). Rename the file, then share again.`;
}

export function packageFileUncheckedMessage(
  owner: PackageFileOwner,
  file: string,
): string {
  return `The ${ownerPhrase(owner)} has a file, ${file}, that is nested too deeply to check for secrets. Simplify it, then share again.`;
}

export function templateInstallSkillSecretMessage(
  finding: SharedSkillSecretFinding,
): string {
  if (finding.nameRule !== undefined)
    return `Couldn't install this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} because one of its skills has a name that looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.nameRule)}). Ask the person who shared it to rename it, then try again.`;
  return `Couldn't install this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} because its skill "${finding.skillName}" looks like it contains a secret (${sharedSkillSecretRuleLabel(finding.rule)} in ${finding.file}). Ask the person who shared it to remove it, then try again.`;
}

export const PACKAGE_PLACEHOLDER_ASSIGNMENT_PATTERN = new RegExp(
  `\\b(?:${SECRET_ASSIGNMENT_KEYS_SOURCE})\\s*(?:=|:)\\s*(?:<[^>\\r\\n]{1,256}>|\\{\\{?[^}\\r\\n]{1,256}\\}?\\}|\\$[A-Za-z_][A-Za-z0-9_]*|\\$\\{[A-Za-z_][A-Za-z0-9_]*\\})`,
  'gi',
);

function isControlCharacter(character: string): boolean {
  const code = character.charCodeAt(0);
  return code <= 0x1f || code === 0x7f;
}

function stripControlCharacters(value: string): string {
  let result = '';
  for (const character of value)
    if (!isControlCharacter(character)) result += character;
  return result;
}

function keepLineBoundaries(value: string): string {
  let result = '';
  for (const character of value)
    result +=
      isControlCharacter(character) &&
      character !== '\t' &&
      character !== '\n' &&
      character !== '\r'
        ? ' '
        : character;
  return result;
}

function blankPlainPipelineExpressions(text: string): string {
  let result = '';
  let position = 0;
  for (;;) {
    const open = text.indexOf('${{', position);
    if (open === -1) break;
    const close = text.indexOf('}}', open + 3);
    if (close === -1) break;
    const inner = text.slice(open + 3, close);
    result += text.slice(position, open);
    result +=
      findSecretMaterialRule(inner, ESCAPES_AS_WRITTEN) === null
        ? '""'
        : text.slice(open, close + 2);
    position = close + 2;
  }
  return result + text.slice(position);
}

function packageReadingRule(reading: string): SecretMaterialRule | null {
  return findSecretMaterialRule(
    blankPlainPipelineExpressions(reading).replace(
      PACKAGE_PLACEHOLDER_ASSIGNMENT_PATTERN,
      neutralizePlaceholderAssignment,
    ),
    ESCAPES_AS_WRITTEN,
  );
}

export function findPackageTextCredentialRule(
  text: string,
  options: EscapeReadingOptions = {},
): SecretMaterialRule | null {
  return asWrittenThenSpaced(options, (read) => {
    const reading = read(text);
    return (
      packageReadingRule(stripControlCharacters(reading)) ??
      packageReadingRule(keepLineBoundaries(reading))
    );
  });
}

function decodePackageFile(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function findPackageFileCredentialRule(
  bytes: Uint8Array,
  options: EscapeReadingOptions = {},
): SecretMaterialRule | null {
  return findPackageTextCredentialRule(decodePackageFile(bytes), options);
}

const TEXT_ESCAPE =
  /\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|x([0-9A-Fa-f]{2})|\/)/g;

export function escapeDecodedCopy(text: string): string | null {
  let decodedAny = false;
  const decoded = text.replace(
    TEXT_ESCAPE,
    (
      escape: string,
      four: string | undefined,
      eight: string | undefined,
      two: string | undefined,
    ): string => {
      const hex = four ?? eight ?? two;
      const codePoint = hex === undefined ? 0x2f : Number.parseInt(hex, 16);
      if (codePoint > 0x10ffff) return escape;
      decodedAny = true;
      return String.fromCodePoint(codePoint);
    },
  );
  return decodedAny ? decoded : null;
}

function escapeDecodedSecretRule(
  text: string,
): SharedTextCredentialRule | null {
  const decoded = escapeDecodedCopy(text);
  return decoded === null
    ? null
    : findSharedTextCredentialRule(decoded, ESCAPES_AS_WRITTEN);
}

function decodedJsonSecretRule(
  text: string,
): SharedTextCredentialRule | 'unreadable' | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  let decoded: string;
  try {
    decoded = JSON.stringify(parsed);
  } catch {
    return 'unreadable';
  }
  const whole = findSharedTextCredentialRule(decoded, ESCAPES_AS_WRITTEN);
  if (whole !== null) return whole;
  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      const rule = findSharedTextCredentialRule(value, ESCAPES_AS_WRITTEN);
      if (rule !== null) return rule;
    } else if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        const keyRule = findSharedTextCredentialRule(key, ESCAPES_AS_WRITTEN);
        if (keyRule !== null) return keyRule;
        if (
          typeof item === 'string' ||
          typeof item === 'number' ||
          typeof item === 'boolean'
        ) {
          const pairRule =
            findSharedTextCredentialRule(
              `${key}: ${String(item)}`,
              ESCAPES_AS_WRITTEN,
            ) ??
            findSharedTextCredentialRule(
              `${key}=${String(item)}`,
              ESCAPES_AS_WRITTEN,
            );
          if (pairRule !== null) return pairRule;
        }
        pending.push(item);
      }
    }
  }
  return null;
}

export function findSharedMemberFileCredentialRule(
  bytes: Uint8Array,
  options: EscapeReadingOptions = {},
): SecretMaterialRule | SharedTextCredentialRule | 'unreadable' | null {
  const text = decodePackageFile(bytes);
  return asWrittenThenSpaced(options, (read) => {
    const reading = read(text);
    return (
      findPackageTextCredentialRule(reading, ESCAPES_AS_WRITTEN) ??
      findSharedTextCredentialRule(reading, ESCAPES_AS_WRITTEN) ??
      decodedJsonSecretRule(reading) ??
      escapeDecodedSecretRule(reading)
    );
  });
}

export type PackageEntryCredentialRule =
  | SecretMaterialRule
  | typeof DEFINITION_CREDENTIAL_RULE;

export interface PackageEntryCredentialFinding {
  readonly rule: PackageEntryCredentialRule;
  readonly field?: string;
  readonly nextStep?: string;
}

export function packageDefinitionDocumentEntry<
  Entry extends { readonly path: string; readonly mode: string },
>(resource: {
  readonly kind: string;
  readonly trees: readonly { readonly entries: readonly Entry[] }[];
}): Entry | null {
  if (!isSharedContainerDefinitionKind(resource.kind)) return null;
  const tree = resource.trees.length === 1 ? resource.trees[0] : undefined;
  const entry =
    tree !== undefined && tree.entries.length === 1
      ? tree.entries[0]
      : undefined;
  return entry !== undefined &&
    entry.path === SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH &&
    entry.mode === 'read'
    ? entry
    : null;
}

function firstJsonFinding<Finding>(
  root: unknown,
  visit: (text: string, kind: 'key' | 'value', path: string) => Finding | null,
): Finding | null {
  const stack: { value: unknown; path: string }[] = [{ value: root, path: '' }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { value, path } = next;
    if (typeof value === 'string') {
      const finding = visit(value, 'value', path);
      if (finding !== null) return finding;
    } else if (Array.isArray(value)) {
      value.forEach((item: unknown, index) =>
        stack.push({ value: item, path: `${path}[${index}]` }),
      );
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        const finding = visit(key, 'key', path);
        if (finding !== null) return finding;
        const segment = credentialPathSegment(key);
        stack.push({
          value: item,
          path: path === '' ? segment : `${path}.${segment}`,
        });
      }
    }
  }
  return null;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

export function findPackageEntryCredential(
  entry: {
    readonly definitionDocument: boolean;
    readonly bytes: Uint8Array;
  },
  options: EscapeReadingOptions = {},
): PackageEntryCredentialFinding | null {
  const text = decodePackageFile(entry.bytes);
  return asWrittenThenSpaced(options, (read) => {
    const reading = read(text);
    return packageEntryFinding(
      entry.definitionDocument,
      reading === text ? entry.bytes : new TextEncoder().encode(reading),
    );
  });
}

function packageEntryFinding(
  definitionDocument: boolean,
  bytes: Uint8Array,
): PackageEntryCredentialFinding | null {
  if (definitionDocument) {
    const parsed = parseSharedContainerDefinitionDocument(bytes, {
      placeholderContents: 'checked',
      escapes: 'as-written',
    });
    if (parsed.ok) {
      return firstJsonFinding(parsed.value, (text, kind, path) =>
        kind === 'key' &&
        findSecretMaterialRule(text, ESCAPES_AS_WRITTEN) !== null
          ? { rule: DEFINITION_CREDENTIAL_RULE, field: path || 'document' }
          : null,
      );
    }
    for (const error of parsed.errors) {
      const field = sharedContainerCredentialErrorField(error);
      const nextStep = sharedContainerCredentialErrorNextStep(error);
      if (field !== null && nextStep !== null)
        return { rule: DEFINITION_CREDENTIAL_RULE, field, nextStep };
    }
  }
  const raw = findPackageFileCredentialRule(bytes, ESCAPES_AS_WRITTEN);
  if (raw !== null) return { rule: raw };
  if (!definitionDocument) return null;
  const decoded = parseJson(decodePackageFile(bytes));
  if (!decoded.ok) return null;
  return firstJsonFinding(decoded.value, (text, kind) => {
    const rule =
      kind === 'key'
        ? findSecretMaterialRule(text, ESCAPES_AS_WRITTEN)
        : findPackageTextCredentialRule(text, ESCAPES_AS_WRITTEN);
    return rule === null ? null : { rule };
  });
}
