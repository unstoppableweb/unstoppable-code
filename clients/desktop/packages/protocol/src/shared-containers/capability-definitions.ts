import {
  validateSharedAgentDocument,
  type SharedAgentDocument,
} from '../agents';
import {
  isCodexSpeed,
  validateSharedAutomationDocument,
  type CodexSpeed,
  type SharedAutomationDocument,
  type SharedAutomationModelConfig,
} from '../automations';
import {
  asWrittenThenSpaced,
  displayableLabel,
  ESCAPES_AS_WRITTEN,
  findSecretMaterialRule,
  type EscapeReadingOptions,
  type SecretMaterialRule,
  isPortableCapabilityPathSegment,
  isSafeCapabilityRelativePath,
} from '../capability-files';
import {
  isValidatedConfiguredPromptReferences,
  validateConfiguredPromptReferences,
  type ConfiguredPromptReference,
} from '../configured-prompt-references';
import { isHookTriggerName, type HookTriggerName } from '../hook-triggers';
import { CAPABILITY_PACKAGE_DEFINITION_KINDS } from '../pipelines/package';
import { isShareablePluginRef, type ShareablePluginRef } from '../plugins';
import { isThinkingLevel } from '../thinking';

export const SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH = 'definition.json';

export const SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION = 1;

export const MAX_SHARED_CONTAINER_DEFINITION_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_SHARED_CONTAINER_PIPELINE_YAML_BYTES = 1024 * 1024;
export const MAX_SHARED_CONTAINER_DEFINITION_NAME_LENGTH = 200;
export const MAX_SHARED_CONTAINER_DEFINITION_DESCRIPTION_BYTES = 4 * 1024;
export const MAX_SHARED_CONTAINER_DEFINITION_REFERENCES = 256;
export const MAX_SHARED_CONTAINER_HOOK_ACTIONS = 32;
export const MAX_SHARED_CONTAINER_HOOK_TEXT_BYTES = 64 * 1024;
export const MAX_SHARED_CONTAINER_HOOK_PIPELINE_INPUTS = 64;
export const MAX_SHARED_CONTAINER_HOOK_PLUGINS = 64;
export const MAX_SHARED_CONTAINER_REPOSITORY_URL_LENGTH = 2048;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_MODEL_LENGTH = 200;

export type SharedContainerDefinitionKind =
  (typeof CAPABILITY_PACKAGE_DEFINITION_KINDS)[number];

export function isSharedContainerDefinitionKind(
  value: unknown,
): value is SharedContainerDefinitionKind {
  return CAPABILITY_PACKAGE_DEFINITION_KINDS.some((kind) => kind === value);
}

export type SharedContainerDefinitionProvenance =
  | { historicalSnapshot: true }
  | { substitutedCurrentDefinition: true };

interface SharedContainerDefinitionDocumentCommon<
  K extends SharedContainerDefinitionKind,
> {
  version: typeof SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION;
  kind: K;
  references: string[];
  provenance?: SharedContainerDefinitionProvenance;
}

export interface SharedContainerPipelineDefinitionDocument extends SharedContainerDefinitionDocumentCommon<'pipeline_definition'> {
  name: string;
  description?: string;
  yaml: string;
}

export interface SharedContainerDefinitionTarget {
  kind: 'source-container';
}

export interface SharedContainerAutomationDefinitionUses {
  pipeline?: string;
  agent?: string;
}

export interface SharedContainerAutomationDefinitionDocument extends SharedContainerDefinitionDocumentCommon<'automation_definition'> {
  automation: SharedAutomationDocument;
  target: SharedContainerDefinitionTarget;
  uses?: SharedContainerAutomationDefinitionUses;
}

export interface SharedContainerAgentDefinitionDocument extends SharedContainerDefinitionDocumentCommon<'agent_definition'> {
  agent: SharedAgentDocument;
}

export interface SharedContainerRepositoryIdentity {
  remoteUrl: string | null;
  layoutName: string;
}

export type SharedContainerHookTarget =
  | { kind: 'project' }
  | { kind: 'workspace-root' }
  | { kind: 'workspace-repo'; repository: SharedContainerRepositoryIdentity };

export interface SharedContainerHookCommandShell {
  windows?: 'cmd' | 'powershell' | 'bash';
  mac?: 'zsh' | 'bash';
}

export type SharedContainerHookModelConfig = SharedAutomationModelConfig;

export type SharedContainerHookPipelineRef =
  | { source: 'bundled'; id: string }
  | { source: 'curated'; id: string }
  | { source: 'project'; path: string }
  | { source: 'packaged'; resourceId: string };

export type SharedContainerHookAction =
  | {
      type: 'command';
      command: string;
      shell?: SharedContainerHookCommandShell;
      interactive?: true;
    }
  | {
      type: 'chat';
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      planMode?: boolean;
      modelConfig?: SharedContainerHookModelConfig;
      agent?: string;
      ifCommand?: string;
      plugins: ShareablePluginRef[];
      allowChatConcurrency?: true;
      autoArchive?: true;
    }
  | {
      type: 'pipeline';
      pipeline: SharedContainerHookPipelineRef;
      inputs?: Record<string, string>;
      modelConfig?: { speed?: CodexSpeed; fastMode?: boolean };
      allowPipelineConcurrency?: true;
    };

export interface SharedContainerHookDefinitionDocument extends SharedContainerDefinitionDocumentCommon<'hook_definition'> {
  triggerName: HookTriggerName;
  target: SharedContainerHookTarget;
  actions: SharedContainerHookAction[];
}

export type SharedContainerDefinitionDocument =
  | SharedContainerPipelineDefinitionDocument
  | SharedContainerAutomationDefinitionDocument
  | SharedContainerAgentDefinitionDocument
  | SharedContainerHookDefinitionDocument;

export type SharedContainerDefinitionValidationResult =
  | { ok: true; value: SharedContainerDefinitionDocument }
  | { ok: false; errors: string[] };

const RESOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

const NAMED_PLACEHOLDER_SOURCE = [
  String.raw`<[^<>\r\n]{1,256}>`,
  String.raw`\$\{\{[^{}\r\n]{1,256}\}\}`,
  String.raw`\{\{[^{}\r\n]{1,256}\}\}`,
  String.raw`\$\((?:[^()\r\n]|\$\([^()\r\n]{0,256}\)){0,1024}\)`,
  String.raw`\$[A-Za-z_][A-Za-z0-9_]*`,
  String.raw`\$\{[A-Za-z_][A-Za-z0-9_]*\}`,
  String.raw`(?:process\.)?env\.[A-Za-z_][A-Za-z0-9_]*`,
].join('|');

const NAMED_PLACEHOLDER_VALUE_PATTERN = new RegExp(
  `^\\s*["']?(?:${NAMED_PLACEHOLDER_SOURCE})["']?\\s*$`,
);

const NAMED_PLACEHOLDER_PATTERN = new RegExp(NAMED_PLACEHOLDER_SOURCE, 'g');

const SECRET_PLACEHOLDER_ASSIGNMENT_PATTERN = new RegExp(
  `(?:api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|token|secret|password|passwd|pwd)["']?\\s*(?:=|:)\\s*["']?(?:${NAMED_PLACEHOLDER_SOURCE})`,
  'gi',
);

export function neutralizePlaceholderAssignment(assignment: string): string {
  const placeholder = assignment.slice(assignment.search(/[=:]/) + 1);
  return findSecretMaterialRule(placeholder, ESCAPES_AS_WRITTEN) === null
    ? 'placeholder=example'
    : assignment;
}

export interface SharedCredentialCheckOptions extends EscapeReadingOptions {
  readonly placeholderContents?: 'checked' | 'ignored';
}

const SECRET_ENV_ASSIGNMENT_PATTERN =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[ \t]*=(?!=)[ \t]*(?=["']?[^\s"'])/gi;

const ENV_ASSIGNMENT_CONTEXT = 160;
const ENV_ASSIGNMENT_NAME_LIMIT = 128;
const LINE_END = /[\n\r\u2028\u2029]/;
const CODE_DECLARATION_BEFORE =
  /(?:^|[\s(;{,])(?:const|let|var|val|final|late|readonly|static|private|public|protected|internal|mut|def|auto|declare|type|interface|export\s+const|export\s+let|export\s+type)\s+(?:[\w$<>[\]?,]+:?\s+){0,4}$/;
const TYPED_BEFORE =
  /(?:^|[\s(;{,])(?:String\??|string|int|bool|boolean|char(?:\s*\*)?|number|byte|Uint8Array|Buffer|Option<[\w<>]+>)\s*$/;
const SHELL_DECLARATION_BEFORE =
  /^[ \t]*(?:export[ \t]+)?(?:readonly|declare)[ \t]+$/;
const KEYWORD_PREFIX = /^(?:new|await|typeof|yield|async)[ \t]+(?=\S)/;
const FUNCTION_START = /^function\b[ \t\w$]*\(/;
const CALL_TO_LINE_END =
  /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*(?:\([^()]*\)|\[[^[\]]*\])+(?:\??\.[A-Za-z_$][\w$]*(?:\([^()]*\)|\[[^[\]]*\])*)*[ \t]*(?:[;,)\]}][ \t]*)*$/;
const KEYWORD_VALUE =
  /^(?:true|false|null|undefined|None|nil|NULL)[ \t]*(?:[;,)\]}][ \t]*)*$/;
const OPERAND_CHAIN = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/;
const OPEN_AT_LINE_END =
  /^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\([^()]*\))?)?[ \t]*(?:[([{][ \t]*)+$/;
const CALL_ARGUMENTS_INSIDE = /[ \t,'"`]/;
const BRACKETED_EXPRESSION_INSIDE = /[ \t,'"`+\-*/%<>=!&|?:]/;
const CLOSING_BRACKET: ReadonlyMap<string, string> = new Map([
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
]);
const TERMINATORS_TO_LINE_END = /^[ \t]*(?:[;,)\]}][ \t]*)*$/;
const TERMINATOR_START = /^[ \t]*[;,)\]}]/;
const CALL_CONTINUATION = /^(?:\??\.[A-Za-z_$][\w$]*|\([^()]*\)|\[[^[\]]*\])+/;
const ARROW_AFTER_PARAMETERS = /^[ \t]*(?::[^=]*)?=>[ \t]*/;
const OPERAND =
  /^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\([^()]*\))?|\d+(?:\.\d+)?)/;
const SPACED_OPERATOR_START = /^[ \t]+(?:\|\||&&|\?\?|===?|!==?|<=?|>=?)[ \t]+/;
const TERNARY_START = /^[ \t]+\?[ \t]+/;
const TERNARY_ELSE = /^[ \t]+:[ \t]+/;
const DECLARED_STARTER =
  /^(?:!+[A-Za-z_$(]|\+\+[A-Za-z_$]|--[A-Za-z_$]|\/(?:[^/\\]|\\.)+\/[a-z]*[ \t]*(?:[;,)]|$))/;
const DECLARED_VALUE =
  /^(?:[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+(?:[ \t]*[;,)(\[]|[ \t]*$)|[A-Za-z_$][\w$]*\??\.?[([]|[A-Za-z_$][\w$.]*<|\([^)]*\)[ \t]*(?::[^=]*)?=>|[A-Za-z_$][\w$]*[ \t]*=>)/;
const NAME_CHARACTER = /[\w$]/;

function closingBracket(segment: string, open: number): number {
  const opener = segment.charAt(open);
  const closer = CLOSING_BRACKET.get(opener);
  if (closer === undefined) return -1;
  let depth = 0;
  for (let index = open; index < segment.length; index += 1) {
    const character = segment.charAt(index);
    if (character === opener) depth += 1;
    else if (character === closer) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function isTemplateValue(segment: string): boolean {
  for (let index = 1; index < segment.length; index += 1) {
    const character = segment.charAt(index);
    if (character === '\\') index += 1;
    else if (character === '`') return false;
    else if (character === '$' && segment.charAt(index + 1) === '{')
      return true;
  }
  return false;
}

interface AssignmentValue {
  readonly segment: string;
  readonly lineInView: boolean;
}

function assignmentValueAt(text: string, from: number): AssignmentValue | null {
  const limit = Math.min(text.length, from + ENV_ASSIGNMENT_CONTEXT);
  let index = from;
  while (
    index < limit &&
    (text.charAt(index) === ' ' || text.charAt(index) === '\t')
  )
    index += 1;
  if (index >= limit) return null;
  const window = text.slice(index, index + ENV_ASSIGNMENT_CONTEXT);
  const end = window.search(LINE_END);
  if (end === 0) return null;
  if (end > 0) return { segment: window.slice(0, end), lineInView: true };
  return {
    segment: window,
    lineInView: index + ENV_ASSIGNMENT_CONTEXT >= text.length,
  };
}

function isKeywordExpression(segment: string, lineInView: boolean): boolean {
  if (FUNCTION_START.test(segment)) return true;
  const prefix = KEYWORD_PREFIX.exec(segment);
  if (!prefix) return false;
  const rest = segment.slice(prefix[0].length);
  return (
    isProvenCodeValue(rest, lineInView) ||
    (lineInView && CALL_TO_LINE_END.test(rest))
  );
}

function isCodeAfterBracket(after: string, lineInView: boolean): boolean {
  const chain = CALL_CONTINUATION.exec(after)?.[0] ?? '';
  const tail = after.slice(chain.length);
  if (lineInView && OPEN_AT_LINE_END.test(tail)) return true;
  if (chain !== '' && !/[)\]]$/.test(chain) && !TERMINATOR_START.test(tail))
    return false;
  return isCodeToLineEnd(tail, lineInView);
}

function isCodeToLineEnd(rest: string, lineInView: boolean): boolean {
  if (lineInView && TERMINATORS_TO_LINE_END.test(rest)) return true;
  return isCodeContinuation(rest, lineInView);
}

function isCodeContinuation(rest: string, lineInView: boolean): boolean {
  const operator = SPACED_OPERATOR_START.exec(rest);
  if (operator)
    return isOperandToLineEnd(rest.slice(operator[0].length), lineInView);
  const ternary = TERNARY_START.exec(rest);
  if (!ternary) return false;
  const then = OPERAND.exec(rest.slice(ternary[0].length));
  if (!then) return false;
  const afterThen = rest.slice(ternary[0].length + then[0].length);
  const otherwise = TERNARY_ELSE.exec(afterThen);
  return (
    otherwise !== null &&
    isOperandToLineEnd(afterThen.slice(otherwise[0].length), lineInView)
  );
}

function isOperandToLineEnd(segment: string, lineInView: boolean): boolean {
  const operand = OPERAND.exec(segment);
  return (
    operand !== null &&
    isCodeToLineEnd(segment.slice(operand[0].length), lineInView)
  );
}

function isProvenCodeValue(segment: string, lineInView: boolean): boolean {
  if (lineInView && KEYWORD_VALUE.test(segment)) return true;
  if (isKeywordExpression(segment, lineInView)) return true;
  if (segment.charAt(0) === '`') return isTemplateValue(segment);
  if (lineInView && OPEN_AT_LINE_END.test(segment)) return true;
  if (CLOSING_BRACKET.has(segment.charAt(0))) {
    const close = closingBracket(segment, 0);
    if (
      close !== 1 &&
      !(close > 0 && BRACKETED_EXPRESSION_INSIDE.test(segment.slice(1, close)))
    )
      return false;
    const after = segment.slice(close + 1);
    const arrow = ARROW_AFTER_PARAMETERS.exec(after);
    if (arrow) {
      const body = after.slice(arrow[0].length);
      return (
        (lineInView && body === '') ||
        isProvenCodeValue(body, lineInView) ||
        isOperandToLineEnd(body, lineInView)
      );
    }
    return isCodeAfterBracket(after, lineInView);
  }
  const operand = OPERAND_CHAIN.exec(segment);
  if (!operand) return false;
  const rest = segment.slice(operand[0].length);
  if (rest.startsWith('(') || rest.startsWith('[')) {
    const close = closingBracket(rest, 0);
    if (close <= 0) return false;
    const inside = rest.slice(1, close);
    const after = rest.slice(close + 1);
    const proven =
      inside === '' ||
      CALL_ARGUMENTS_INSIDE.test(inside) ||
      operand[0].includes('.') ||
      (rest.startsWith('(') && /^\??\.[A-Za-z_$]/.test(after));
    return proven && isCodeAfterBracket(after, lineInView);
  }
  return isCodeContinuation(rest, lineInView);
}

function isCodeAssignment(text: string, at: number): boolean {
  let start = at;
  const nameLimit = Math.max(0, at - ENV_ASSIGNMENT_NAME_LIMIT);
  while (start > nameLimit && NAME_CHARACTER.test(text.charAt(start - 1)))
    start -= 1;
  const equals = text.indexOf('=', at);
  const arrow = text.charAt(equals + 1) === '>';
  const value = assignmentValueAt(text, equals + (arrow ? 2 : 1));
  if (value === null) return false;
  const { segment, lineInView } = value;
  const first = segment.charAt(0);
  if (first === '"' || first === "'") return false;
  const spaced =
    /[ \t]/.test(text.charAt(equals - 1)) &&
    /[ \t]/.test(text.charAt(equals + 1));
  if (first === '`') return (arrow || spaced) && isTemplateValue(segment);
  if (arrow) return isProvenCodeValue(segment, lineInView);
  if (!spaced) return lineInView && KEYWORD_VALUE.test(segment);
  if (isProvenCodeValue(segment, lineInView)) return true;
  const window = text.slice(Math.max(0, start - ENV_ASSIGNMENT_CONTEXT), start);
  const lineStart = Math.max(
    window.lastIndexOf('\n'),
    window.lastIndexOf('\r'),
    window.lastIndexOf('\u2028'),
    window.lastIndexOf('\u2029'),
  );
  const before = window.slice(lineStart + 1);
  const declared =
    !SHELL_DECLARATION_BEFORE.test(before) &&
    (CODE_DECLARATION_BEFORE.test(before) || TYPED_BEFORE.test(before));
  return (
    declared && (DECLARED_STARTER.test(segment) || DECLARED_VALUE.test(segment))
  );
}

function containsEnvSecretAssignment(text: string): boolean {
  for (const match of text.matchAll(SECRET_ENV_ASSIGNMENT_PATTERN))
    if (!isCodeAssignment(text, match.index)) return true;
  return false;
}

const URL_USER_INFO_PATTERN =
  /(?<=[A-Za-z0-9+.-]):\/\/[^\s/?#@:]*:([^\s/?#@]+)@(?!sha\d+:)/g;

const USER_FLAG_PATTERN =
  /(?:^|[\s"'`])(?:-u|--user)(?:[ \t]+|=)["']?([^\s"':]+):([^\s"']+)/g;

const SECRET_KEY_NAME_PATTERN =
  /(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)$/i;

const PLACEHOLDER_MARKER = '\u0001';

function isPlaceholderMarker(value: string): boolean {
  return value.length > 0 && value.split(PLACEHOLDER_MARKER).join('') === '';
}

function containsUserInfoCredential(
  text: string,
  checkContents: boolean,
): boolean {
  const marked = text.replace(NAMED_PLACEHOLDER_PATTERN, (placeholder) =>
    !checkContents ||
    findSecretMaterialRule(placeholder, ESCAPES_AS_WRITTEN) === null
      ? PLACEHOLDER_MARKER
      : placeholder,
  );
  for (const match of Array.from(marked.matchAll(URL_USER_INFO_PATTERN))) {
    const password = match[1];
    if (password !== undefined && !isPlaceholderMarker(password)) return true;
  }
  for (const match of Array.from(marked.matchAll(USER_FLAG_PATTERN))) {
    const user = match[1];
    const password = match[2];
    if (user === undefined || password === undefined) continue;
    if (isPlaceholderMarker(password)) continue;
    if (/^\d+$/.test(user) && /^\d+$/.test(password)) continue;
    return true;
  }
  return false;
}

const MACHINE_PATH_PATTERN =
  /(?:^|[\s"'`=:(\[{,;|>])(?:\/Users\/[^\s/"'`]+|\/home\/[^\s/"'`]+|\/root\/|\/(?:private\/)?var\/folders\/|[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|\\\\[^\s\\]+\\[^\s\\]+)|file:\/\//i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isResourceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    RESOURCE_ID_PATTERN.test(value) &&
    isPortableCapabilityPathSegment(value, { maxLength: MAX_IDENTIFIER_LENGTH })
  );
}

export type SharedTextCredentialRule =
  | SecretMaterialRule
  | 'env_assignment'
  | 'url_credentials';

export function findSharedTextCredentialRule(
  text: string,
  options: SharedCredentialCheckOptions = {},
): SharedTextCredentialRule | null {
  return asWrittenThenSpaced(options, (read) =>
    sharedTextReadingRule(read(text), options),
  );
}

export function sharedTextLabelCheck(
  text: string,
): SharedTextCredentialRule | null {
  return findSharedTextCredentialRule(text, ESCAPES_AS_WRITTEN);
}

function sharedTextReadingRule(
  text: string,
  options: SharedCredentialCheckOptions,
): SharedTextCredentialRule | null {
  const checkContents = options.placeholderContents !== 'ignored';
  const neutralized = text.replace(
    SECRET_PLACEHOLDER_ASSIGNMENT_PATTERN,
    (assignment) =>
      checkContents
        ? neutralizePlaceholderAssignment(assignment)
        : 'placeholder=example',
  );
  const material = findSecretMaterialRule(neutralized, ESCAPES_AS_WRITTEN);
  if (material !== null) return material;
  if (containsEnvSecretAssignment(neutralized)) return 'env_assignment';
  if (containsUserInfoCredential(text, checkContents)) return 'url_credentials';
  return null;
}

function isSecretKeyedValue(key: string, value: string): boolean {
  return (
    SECRET_KEY_NAME_PATTERN.test(key) &&
    value.trim().length > 0 &&
    !NAMED_PLACEHOLDER_VALUE_PATTERN.test(value)
  );
}

export function sharedContainerDefinitionTextContainsMachinePath(
  text: string,
): boolean {
  return MACHINE_PATH_PATTERN.test(text);
}

function scanStrings(
  value: unknown,
  path: string,
  errors: string[],
  seen: { credential: boolean; machinePath: boolean },
  options: SharedCredentialCheckOptions,
  credentialFindings: string[] = errors,
): void {
  if (typeof value === 'string') {
    const rule = seen.credential
      ? null
      : findSharedTextCredentialRule(value, options);
    if (rule !== null) {
      seen.credential = true;
      credentialFindings.push(credentialError(path, rule));
    }
    if (
      !seen.machinePath &&
      sharedContainerDefinitionTextContainsMachinePath(value)
    ) {
      seen.machinePath = true;
      errors.push(`${path} contains an absolute machine path`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      scanStrings(
        item,
        `${path}[${index}]`,
        errors,
        seen,
        options,
        credentialFindings,
      ),
    );
    return;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      const keyPath = `${path}.${credentialPathSegment(key)}`;
      if (
        !seen.credential &&
        typeof item === 'string' &&
        isSecretKeyedValue(key, item)
      ) {
        seen.credential = true;
        credentialFindings.push(credentialError(keyPath));
      }
      scanStrings(item, keyPath, errors, seen, options, credentialFindings);
    }
  }
}

const CREDENTIAL_ERROR_INFIX = ' may contain a credential. ';

export const CREDENTIAL_PLACEHOLDER_NEXT_STEP =
  'Replace it with a placeholder such as ${{ secrets.NAME }}.';

export const CREDENTIAL_HEADER_NEXT_STEP =
  'Remove the header line, or say which header to send without writing its value.';

export function credentialNextStep(
  rule: SharedTextCredentialRule | null,
): string {
  return rule === 'auth_header'
    ? CREDENTIAL_HEADER_NEXT_STEP
    : CREDENTIAL_PLACEHOLDER_NEXT_STEP;
}

export function credentialPathSegment(key: string): string {
  return displayableLabel(key, '[redacted key]', (text) =>
    findSecretMaterialRule(text, ESCAPES_AS_WRITTEN),
  );
}

function credentialError(
  path: string,
  rule: SharedTextCredentialRule | null = null,
): string {
  return `${path}${CREDENTIAL_ERROR_INFIX}${credentialNextStep(rule)}`;
}

function parseCredentialError(
  error: string,
): { field: string; nextStep: string } | null {
  for (const nextStep of [
    CREDENTIAL_PLACEHOLDER_NEXT_STEP,
    CREDENTIAL_HEADER_NEXT_STEP,
  ]) {
    const suffix = `${CREDENTIAL_ERROR_INFIX}${nextStep}`;
    if (error.endsWith(suffix))
      return { field: error.slice(0, -suffix.length), nextStep };
  }
  return null;
}

export function sharedContainerCredentialErrorNextStep(
  error: string,
): string | null {
  return parseCredentialError(error)?.nextStep ?? null;
}

export function sharedContainerCredentialErrorField(
  error: string,
): string | null {
  return parseCredentialError(error)?.field ?? null;
}

function validateReferences(
  value: unknown,
  errors: string[],
): string[] | undefined {
  if (!Array.isArray(value)) {
    errors.push('references must be an array');
    return undefined;
  }
  if (value.length > MAX_SHARED_CONTAINER_DEFINITION_REFERENCES) {
    errors.push('references exceed the limit');
    return undefined;
  }
  const items: unknown[] = value;
  const references: string[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!isResourceId(item)) {
      errors.push(`references[${index}] is not a resource id`);
      continue;
    }
    if (references.includes(item)) {
      errors.push(`references[${index}] is duplicated`);
      continue;
    }
    references.push(item);
  }
  return references.sort(compareStrings);
}

function validateProvenance(
  value: unknown,
  errors: string[],
): SharedContainerDefinitionProvenance | undefined {
  if (value === undefined) return undefined;
  if (isRecord(value) && Object.keys(value).length === 1) {
    if (value.historicalSnapshot === true) return { historicalSnapshot: true };
    if (value.substitutedCurrentDefinition === true)
      return { substitutedCurrentDefinition: true };
  }
  errors.push(
    'provenance must be { historicalSnapshot: true } or { substitutedCurrentDefinition: true }',
  );
  return undefined;
}

function validateName(
  value: unknown,
  label: string,
  errors: string[],
): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push(`${label} is required`);
    return undefined;
  }
  if (value.length > MAX_SHARED_CONTAINER_DEFINITION_NAME_LENGTH) {
    errors.push(
      `${label} exceeds ${MAX_SHARED_CONTAINER_DEFINITION_NAME_LENGTH} characters`,
    );
    return undefined;
  }
  return value;
}

function requireReferenced(
  id: string,
  references: readonly string[] | undefined,
  label: string,
  errors: string[],
): void {
  if (references && !references.includes(id))
    errors.push(`${label} must also be listed in references`);
}

function validateBoundedText(
  value: unknown,
  label: string,
  maxBytes: number,
  errors: string[],
  options: { allowEmpty?: boolean } = {},
): string | undefined {
  if (
    typeof value !== 'string' ||
    (!options.allowEmpty && value.trim().length === 0)
  ) {
    errors.push(`${label} must be a non-empty string`);
    return undefined;
  }
  if (utf8ByteLength(value) > maxBytes) {
    errors.push(`${label} exceeds ${maxBytes} bytes`);
    return undefined;
  }
  return value;
}

const COMMON_KEYS = ['version', 'kind', 'references', 'provenance'] as const;

function validatePipelineDocument(
  doc: Record<string, unknown>,
  references: string[] | undefined,
  provenance: SharedContainerDefinitionProvenance | undefined,
  errors: string[],
): SharedContainerPipelineDefinitionDocument | undefined {
  const extra = unknownKeys(doc, [
    ...COMMON_KEYS,
    'name',
    'description',
    'yaml',
  ]);
  if (extra.length > 0)
    errors.push(`Pipeline definition has unknown fields: ${extra.join(', ')}`);
  const name = validateName(doc.name, 'name', errors);
  let description: string | undefined;
  if (doc.description !== undefined) {
    description = validateBoundedText(
      doc.description,
      'description',
      MAX_SHARED_CONTAINER_DEFINITION_DESCRIPTION_BYTES,
      errors,
      { allowEmpty: true },
    );
  }
  const yaml = validateBoundedText(
    doc.yaml,
    'yaml',
    MAX_SHARED_CONTAINER_PIPELINE_YAML_BYTES,
    errors,
  );
  if (
    name === undefined ||
    yaml === undefined ||
    references === undefined ||
    (doc.description !== undefined && description === undefined)
  )
    return undefined;
  return {
    version: SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION,
    kind: 'pipeline_definition',
    references,
    ...(provenance ? { provenance } : {}),
    name,
    ...(description !== undefined ? { description } : {}),
    yaml,
  };
}

function automationHasRepositoryFileReference(
  automation: SharedAutomationDocument,
): boolean {
  const action = automation.action;
  if (action.type === 'worktree_pipeline') return false;
  return (action.promptReferences ?? []).some(
    (reference) => reference.kind === 'file' && reference.root.kind === 'repo',
  );
}

function validateAutomationDocument(
  doc: Record<string, unknown>,
  references: string[] | undefined,
  provenance: SharedContainerDefinitionProvenance | undefined,
  errors: string[],
): SharedContainerAutomationDefinitionDocument | undefined {
  const extra = unknownKeys(doc, [
    ...COMMON_KEYS,
    'automation',
    'target',
    'uses',
  ]);
  if (extra.length > 0)
    errors.push(
      `Automation definition has unknown fields: ${extra.join(', ')}`,
    );
  const validated = validateSharedAutomationDocument(doc.automation);
  if (!validated.ok) {
    errors.push(`automation: ${validated.error}`);
  }
  const automation = validated.ok ? validated.document : undefined;
  if (
    !isRecord(doc.target) ||
    doc.target.kind !== 'source-container' ||
    unknownKeys(doc.target, ['kind']).length > 0
  ) {
    errors.push("target must be { kind: 'source-container' }");
  }
  let uses: SharedContainerAutomationDefinitionUses | undefined;
  if (doc.uses !== undefined) {
    if (
      !isRecord(doc.uses) ||
      unknownKeys(doc.uses, ['pipeline', 'agent']).length > 0
    ) {
      errors.push('uses may only name a pipeline and an agent');
    } else {
      uses = {};
      if (doc.uses.pipeline !== undefined) {
        if (isResourceId(doc.uses.pipeline)) uses.pipeline = doc.uses.pipeline;
        else errors.push('uses.pipeline is not a resource id');
      }
      if (doc.uses.agent !== undefined) {
        if (isResourceId(doc.uses.agent)) uses.agent = doc.uses.agent;
        else errors.push('uses.agent is not a resource id');
      }
      if (Object.keys(uses).length === 0) {
        errors.push('uses must name a pipeline or an agent');
      }
    }
  }
  if (automation) {
    if (automation.capabilityPackage !== undefined)
      errors.push(
        'automation must not carry its own capability package; the container package carries capabilities',
      );
    const action = automation.action;
    if (action.type === 'app_advisor_prompt')
      errors.push('App Advisor automations do not target a shared container');
    if (action.type === 'worktree_pipeline') {
      if (action.pipeline.source === 'inline')
        errors.push(
          'An inline pipeline must travel as its own pipeline definition',
        );
      if (action.pipeline.source === 'unresolved' && !uses?.pipeline)
        errors.push(
          'A container pipeline automation must name its packaged pipeline in uses.pipeline',
        );
      if (uses?.pipeline && action.pipeline.source !== 'unresolved')
        errors.push('uses.pipeline requires an unresolved pipeline reference');
      if (uses?.agent)
        errors.push('uses.agent applies only to prompt automations');
    } else if (uses?.pipeline) {
      errors.push('uses.pipeline applies only to pipeline automations');
    }
    if (automationHasRepositoryFileReference(automation))
      errors.push(
        'Repository file references name a local repository and cannot travel',
      );
  }
  if (uses?.pipeline)
    requireReferenced(uses.pipeline, references, 'uses.pipeline', errors);
  if (uses?.agent)
    requireReferenced(uses.agent, references, 'uses.agent', errors);
  if (!automation || references === undefined) return undefined;
  return {
    version: SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION,
    kind: 'automation_definition',
    references,
    ...(provenance ? { provenance } : {}),
    automation,
    target: { kind: 'source-container' },
    ...(uses ? { uses } : {}),
  };
}

function validateAgentDocument(
  doc: Record<string, unknown>,
  references: string[] | undefined,
  provenance: SharedContainerDefinitionProvenance | undefined,
  errors: string[],
): SharedContainerAgentDefinitionDocument | undefined {
  const extra = unknownKeys(doc, [...COMMON_KEYS, 'agent']);
  if (extra.length > 0)
    errors.push(`Agent definition has unknown fields: ${extra.join(', ')}`);
  if (isRecord(doc.agent)) {
    const agentExtra = unknownKeys(doc.agent, [
      'version',
      'id',
      'name',
      'baseModel',
      'instructions',
      'plugins',
    ]);
    if (agentExtra.length > 0)
      errors.push(`agent has unknown fields: ${agentExtra.join(', ')}`);
  }
  const validated = validateSharedAgentDocument(doc.agent);
  if (!validated.ok) {
    errors.push(`agent: ${validated.error}`);
    return undefined;
  }
  if (references === undefined) return undefined;
  return {
    version: SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION,
    kind: 'agent_definition',
    references,
    ...(provenance ? { provenance } : {}),
    agent: validated.document,
  };
}

function isSanitizedRemoteUrl(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_SHARED_CONTAINER_REPOSITORY_URL_LENGTH
  )
    return false;
  if (/\s/.test(value)) return false;
  if (/^git@[^:/\s]+:[^?#\s]+$/.test(value)) return true;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' ||
        url.protocol === 'http:' ||
        url.protocol === 'ssh:' ||
        url.protocol === 'git:') &&
      url.hostname.length > 0 &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

function validateHookTarget(
  value: unknown,
  errors: string[],
): SharedContainerHookTarget | undefined {
  if (!isRecord(value)) {
    errors.push('target must be an object');
    return undefined;
  }
  if (value.kind === 'project' || value.kind === 'workspace-root') {
    if (unknownKeys(value, ['kind']).length > 0) {
      errors.push('target has unknown fields');
      return undefined;
    }
    return { kind: value.kind };
  }
  if (value.kind !== 'workspace-repo') {
    errors.push('target.kind is invalid');
    return undefined;
  }
  if (unknownKeys(value, ['kind', 'repository']).length > 0) {
    errors.push('target has unknown fields');
    return undefined;
  }
  const repository = value.repository;
  if (
    !isRecord(repository) ||
    unknownKeys(repository, ['remoteUrl', 'layoutName']).length > 0
  ) {
    errors.push('target.repository must name a remote URL and a layout name');
    return undefined;
  }
  const remoteUrl = repository.remoteUrl;
  if (
    remoteUrl !== null &&
    (typeof remoteUrl !== 'string' || !isSanitizedRemoteUrl(remoteUrl))
  ) {
    errors.push(
      'target.repository.remoteUrl must be a credential-free remote URL or null',
    );
    return undefined;
  }
  if (
    !isPortableCapabilityPathSegment(repository.layoutName, { maxLength: 255 })
  ) {
    errors.push(
      'target.repository.layoutName must be one portable path segment',
    );
    return undefined;
  }
  return {
    kind: 'workspace-repo',
    repository: { remoteUrl, layoutName: repository.layoutName },
  };
}

function validateModelConfig(
  value: unknown,
  label: string,
  errors: string[],
): SharedContainerHookModelConfig | undefined {
  if (
    !isRecord(value) ||
    unknownKeys(value, ['model', 'thinkingLevel', 'speed', 'fastMode']).length >
      0
  ) {
    errors.push(`${label} is invalid`);
    return undefined;
  }
  const config: SharedContainerHookModelConfig = {};
  if (value.model !== undefined) {
    if (
      typeof value.model !== 'string' ||
      value.model.trim().length === 0 ||
      value.model.length > MAX_MODEL_LENGTH ||
      value.model.startsWith('agent_model_')
    ) {
      errors.push(`${label}.model must be a provider model id`);
      return undefined;
    }
    config.model = value.model;
  }
  if (value.thinkingLevel !== undefined) {
    if (!isThinkingLevel(value.thinkingLevel)) {
      errors.push(`${label}.thinkingLevel is invalid`);
      return undefined;
    }
    config.thinkingLevel = value.thinkingLevel;
  }
  if (value.speed !== undefined) {
    if (!isCodexSpeed(value.speed)) {
      errors.push(`${label}.speed is invalid`);
      return undefined;
    }
    config.speed = value.speed;
  }
  if (value.fastMode !== undefined) {
    if (typeof value.fastMode !== 'boolean') {
      errors.push(`${label}.fastMode is invalid`);
      return undefined;
    }
    config.fastMode = value.fastMode;
  }
  return config;
}

function validateHookPipelineRef(
  value: unknown,
  label: string,
  errors: string[],
): SharedContainerHookPipelineRef | undefined {
  if (!isRecord(value)) {
    errors.push(`${label} must be an object`);
    return undefined;
  }
  if (value.source === 'bundled' || value.source === 'curated') {
    if (
      unknownKeys(value, ['source', 'id']).length > 0 ||
      typeof value.id !== 'string' ||
      value.id.trim().length === 0 ||
      value.id.length > MAX_IDENTIFIER_LENGTH
    ) {
      errors.push(`${label} must name a ${value.source} pipeline id`);
      return undefined;
    }
    return { source: value.source, id: value.id };
  }
  if (value.source === 'project') {
    if (
      unknownKeys(value, ['source', 'path']).length > 0 ||
      !isSafeCapabilityRelativePath(value.path, {
        maxPathLength: 1_024,
        maxSegmentLength: 255,
      })
    ) {
      errors.push(`${label}.path must be a safe repository-relative path`);
      return undefined;
    }
    return { source: 'project', path: value.path };
  }
  if (value.source === 'packaged') {
    if (
      unknownKeys(value, ['source', 'resourceId']).length > 0 ||
      !isResourceId(value.resourceId)
    ) {
      errors.push(`${label}.resourceId is not a resource id`);
      return undefined;
    }
    return { source: 'packaged', resourceId: value.resourceId };
  }
  errors.push(`${label}.source is invalid`);
  return undefined;
}

function validateHookAction(
  value: unknown,
  label: string,
  references: readonly string[] | undefined,
  errors: string[],
): SharedContainerHookAction | undefined {
  if (!isRecord(value)) {
    errors.push(`${label} must be an object`);
    return undefined;
  }
  if (value.type === 'command') {
    const extra = unknownKeys(value, [
      'type',
      'command',
      'shell',
      'interactive',
    ]);
    if (extra.length > 0) {
      errors.push(`${label} has unknown fields: ${extra.join(', ')}`);
      return undefined;
    }
    const command = validateBoundedText(
      value.command,
      `${label}.command`,
      MAX_SHARED_CONTAINER_HOOK_TEXT_BYTES,
      errors,
    );
    let shell: SharedContainerHookCommandShell | undefined;
    if (value.shell !== undefined) {
      const raw = value.shell;
      if (
        !isRecord(raw) ||
        unknownKeys(raw, ['windows', 'mac']).length > 0 ||
        (raw.windows !== undefined &&
          raw.windows !== 'cmd' &&
          raw.windows !== 'powershell' &&
          raw.windows !== 'bash') ||
        (raw.mac !== undefined && raw.mac !== 'zsh' && raw.mac !== 'bash') ||
        (raw.windows === undefined && raw.mac === undefined)
      ) {
        errors.push(`${label}.shell is invalid`);
        return undefined;
      }
      shell = {};
      if (
        raw.windows === 'cmd' ||
        raw.windows === 'powershell' ||
        raw.windows === 'bash'
      )
        shell.windows = raw.windows;
      if (raw.mac === 'zsh' || raw.mac === 'bash') shell.mac = raw.mac;
    }
    if (value.interactive !== undefined && value.interactive !== true) {
      errors.push(`${label}.interactive must be true when present`);
      return undefined;
    }
    if (command === undefined) return undefined;
    return {
      type: 'command',
      command,
      ...(shell ? { shell } : {}),
      ...(value.interactive === true ? { interactive: true } : {}),
    };
  }
  if (value.type === 'chat') {
    const extra = unknownKeys(value, [
      'type',
      'prompt',
      'promptReferences',
      'planMode',
      'modelConfig',
      'agent',
      'ifCommand',
      'plugins',
      'allowChatConcurrency',
      'autoArchive',
    ]);
    if (extra.length > 0) {
      errors.push(`${label} has unknown fields: ${extra.join(', ')}`);
      return undefined;
    }
    const prompt = validateBoundedText(
      value.prompt,
      `${label}.prompt`,
      MAX_SHARED_CONTAINER_HOOK_TEXT_BYTES,
      errors,
    );
    if (prompt === undefined) return undefined;
    let promptReferences: ConfiguredPromptReference[] | undefined;
    if (value.promptReferences !== undefined) {
      if (
        !isValidatedConfiguredPromptReferences(prompt, value.promptReferences, {
          portableOnly: true,
        })
      ) {
        errors.push(
          `${label}.promptReferences: ${
            validateConfiguredPromptReferences(prompt, value.promptReferences, {
              portableOnly: true,
            }) ?? 'invalid'
          }`,
        );
        return undefined;
      }
      if (
        value.promptReferences.some(
          (reference) =>
            reference.kind === 'file' && reference.root.kind === 'repo',
        )
      ) {
        errors.push(
          `${label}.promptReferences name a local repository and cannot travel`,
        );
        return undefined;
      }
      promptReferences = value.promptReferences;
    }
    if (value.planMode !== undefined && typeof value.planMode !== 'boolean') {
      errors.push(`${label}.planMode must be a boolean`);
      return undefined;
    }
    const modelConfig =
      value.modelConfig === undefined
        ? undefined
        : validateModelConfig(
            value.modelConfig,
            `${label}.modelConfig`,
            errors,
          );
    if (value.modelConfig !== undefined && modelConfig === undefined)
      return undefined;
    let agent: string | undefined;
    if (value.agent !== undefined) {
      if (!isResourceId(value.agent)) {
        errors.push(`${label}.agent is not a resource id`);
        return undefined;
      }
      agent = value.agent;
      if (modelConfig?.model !== undefined) {
        errors.push(`${label} cannot name both a model and an agent`);
        return undefined;
      }
      requireReferenced(agent, references, `${label}.agent`, errors);
    }
    let ifCommand: string | undefined;
    if (value.ifCommand !== undefined) {
      ifCommand = validateBoundedText(
        value.ifCommand,
        `${label}.ifCommand`,
        MAX_SHARED_CONTAINER_HOOK_TEXT_BYTES,
        errors,
      );
      if (ifCommand === undefined) return undefined;
    }
    if (
      !Array.isArray(value.plugins) ||
      value.plugins.length > MAX_SHARED_CONTAINER_HOOK_PLUGINS
    ) {
      errors.push(`${label}.plugins must be a bounded array`);
      return undefined;
    }
    const plugins: ShareablePluginRef[] = [];
    for (const plugin of value.plugins) {
      if (!isShareablePluginRef(plugin)) {
        errors.push(`${label}.plugins must all be shareable plugin refs`);
        return undefined;
      }
      plugins.push(plugin);
    }
    for (const flag of ['allowChatConcurrency', 'autoArchive'] as const) {
      if (value[flag] !== undefined && value[flag] !== true) {
        errors.push(`${label}.${flag} must be true when present`);
        return undefined;
      }
    }
    return {
      type: 'chat',
      prompt,
      ...(promptReferences ? { promptReferences } : {}),
      ...(typeof value.planMode === 'boolean'
        ? { planMode: value.planMode }
        : {}),
      ...(modelConfig ? { modelConfig } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(ifCommand !== undefined ? { ifCommand } : {}),
      plugins,
      ...(value.allowChatConcurrency === true
        ? { allowChatConcurrency: true }
        : {}),
      ...(value.autoArchive === true ? { autoArchive: true } : {}),
    };
  }
  if (value.type === 'pipeline') {
    const extra = unknownKeys(value, [
      'type',
      'pipeline',
      'inputs',
      'modelConfig',
      'allowPipelineConcurrency',
    ]);
    if (extra.length > 0) {
      errors.push(`${label} has unknown fields: ${extra.join(', ')}`);
      return undefined;
    }
    const pipeline = validateHookPipelineRef(
      value.pipeline,
      `${label}.pipeline`,
      errors,
    );
    if (!pipeline) return undefined;
    if (pipeline.source === 'packaged')
      requireReferenced(
        pipeline.resourceId,
        references,
        `${label}.pipeline.resourceId`,
        errors,
      );
    let inputs: Record<string, string> | undefined;
    if (value.inputs !== undefined) {
      if (
        !isRecord(value.inputs) ||
        Object.keys(value.inputs).length >
          MAX_SHARED_CONTAINER_HOOK_PIPELINE_INPUTS
      ) {
        errors.push(`${label}.inputs must be a bounded object`);
        return undefined;
      }
      inputs = {};
      for (const [key, input] of Object.entries(value.inputs)) {
        if (
          key.length === 0 ||
          key.length > MAX_IDENTIFIER_LENGTH ||
          typeof input !== 'string' ||
          utf8ByteLength(input) > MAX_SHARED_CONTAINER_HOOK_TEXT_BYTES
        ) {
          errors.push(`${label}.inputs.${key} is invalid`);
          return undefined;
        }
        inputs[key] = input;
      }
    }
    let modelConfig: { speed?: CodexSpeed; fastMode?: boolean } | undefined;
    if (value.modelConfig !== undefined) {
      const raw = value.modelConfig;
      if (
        !isRecord(raw) ||
        unknownKeys(raw, ['speed', 'fastMode']).length > 0 ||
        (raw.speed !== undefined && !isCodexSpeed(raw.speed)) ||
        (raw.fastMode !== undefined && typeof raw.fastMode !== 'boolean')
      ) {
        errors.push(`${label}.modelConfig is invalid`);
        return undefined;
      }
      modelConfig = {};
      if (isCodexSpeed(raw.speed)) modelConfig.speed = raw.speed;
      if (typeof raw.fastMode === 'boolean')
        modelConfig.fastMode = raw.fastMode;
    }
    if (
      value.allowPipelineConcurrency !== undefined &&
      value.allowPipelineConcurrency !== true
    ) {
      errors.push(
        `${label}.allowPipelineConcurrency must be true when present`,
      );
      return undefined;
    }
    return {
      type: 'pipeline',
      pipeline,
      ...(inputs ? { inputs } : {}),
      ...(modelConfig ? { modelConfig } : {}),
      ...(value.allowPipelineConcurrency === true
        ? { allowPipelineConcurrency: true }
        : {}),
    };
  }
  errors.push(`${label}.type is invalid`);
  return undefined;
}

function validateHookDocument(
  doc: Record<string, unknown>,
  references: string[] | undefined,
  provenance: SharedContainerDefinitionProvenance | undefined,
  errors: string[],
): SharedContainerHookDefinitionDocument | undefined {
  const extra = unknownKeys(doc, [
    ...COMMON_KEYS,
    'triggerName',
    'target',
    'actions',
  ]);
  if (extra.length > 0)
    errors.push(`Hook definition has unknown fields: ${extra.join(', ')}`);
  const triggerName =
    typeof doc.triggerName === 'string' && isHookTriggerName(doc.triggerName)
      ? doc.triggerName
      : undefined;
  if (!triggerName) errors.push('triggerName is not a supported hook trigger');
  const target = validateHookTarget(doc.target, errors);
  if (
    !Array.isArray(doc.actions) ||
    doc.actions.length === 0 ||
    doc.actions.length > MAX_SHARED_CONTAINER_HOOK_ACTIONS
  ) {
    errors.push(
      `actions must list 1 to ${MAX_SHARED_CONTAINER_HOOK_ACTIONS} hook actions`,
    );
    return undefined;
  }
  const actions: SharedContainerHookAction[] = [];
  doc.actions.forEach((action, index) => {
    const validated = validateHookAction(
      action,
      `actions[${index}]`,
      references,
      errors,
    );
    if (validated) actions.push(validated);
  });
  if (
    !triggerName ||
    !target ||
    references === undefined ||
    actions.length !== doc.actions.length
  )
    return undefined;
  return {
    version: SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION,
    kind: 'hook_definition',
    references,
    ...(provenance ? { provenance } : {}),
    triggerName,
    target,
    actions,
  };
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      const item = value[key];
      if (item !== undefined) sorted[key] = stableValue(item);
    }
    return sorted;
  }
  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function validateSharedContainerDefinitionDocument(
  value: unknown,
  options: SharedCredentialCheckOptions = { placeholderContents: 'ignored' },
  credentialFindings?: string[],
): SharedContainerDefinitionValidationResult {
  if (!isRecord(value))
    return { ok: false, errors: ['Definition document must be an object'] };
  const errors: string[] = [];
  if (value.version !== SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION)
    errors.push(
      `Unsupported definition document version; expected ${SHARED_CONTAINER_DEFINITION_DOCUMENT_VERSION}`,
    );
  if (!isSharedContainerDefinitionKind(value.kind))
    return {
      ok: false,
      errors: [...errors, 'Definition document kind is invalid'],
    };
  const references = validateReferences(value.references, errors);
  const provenance = validateProvenance(value.provenance, errors);
  let document: SharedContainerDefinitionDocument | undefined;
  switch (value.kind) {
    case 'pipeline_definition':
      document = validatePipelineDocument(
        value,
        references,
        provenance,
        errors,
      );
      break;
    case 'automation_definition':
      document = validateAutomationDocument(
        value,
        references,
        provenance,
        errors,
      );
      break;
    case 'agent_definition':
      document = validateAgentDocument(value, references, provenance, errors);
      break;
    case 'hook_definition':
      document = validateHookDocument(value, references, provenance, errors);
      break;
  }
  if (document) {
    scanStrings(
      document,
      value.kind,
      errors,
      { credential: false, machinePath: false },
      options,
      credentialFindings,
    );
    if (
      utf8ByteLength(stableStringify(document)) >
      MAX_SHARED_CONTAINER_DEFINITION_DOCUMENT_BYTES
    )
      errors.push(
        `Definition document exceeds ${MAX_SHARED_CONTAINER_DEFINITION_DOCUMENT_BYTES} bytes`,
      );
  }
  if (errors.length > 0 || !document) {
    return {
      ok: false,
      errors: errors.length > 0 ? errors : ['Definition document is invalid'],
    };
  }
  return { ok: true, value: document };
}

export function canonicalizeSharedContainerDefinitionDocument(
  document: SharedContainerDefinitionDocument,
): string {
  const validated = validateSharedContainerDefinitionDocument(document);
  if (!validated.ok)
    throw new Error(
      `Invalid shared container definition document: ${validated.errors.join('; ')}`,
    );
  return stableStringify(validated.value);
}

export function encodeSharedContainerDefinitionDocument(
  document: SharedContainerDefinitionDocument,
): Uint8Array {
  return new TextEncoder().encode(
    canonicalizeSharedContainerDefinitionDocument(document),
  );
}

export function parseSharedContainerDefinitionDocument(
  bytes: Uint8Array,
  options: SharedCredentialCheckOptions = { placeholderContents: 'ignored' },
): SharedContainerDefinitionValidationResult {
  return parseDefinitionDocument(bytes, options, undefined);
}

function parseDefinitionDocument(
  bytes: Uint8Array,
  options: SharedCredentialCheckOptions,
  credentialFindings: string[] | undefined,
): SharedContainerDefinitionValidationResult {
  if (bytes.byteLength > MAX_SHARED_CONTAINER_DEFINITION_DOCUMENT_BYTES)
    return {
      ok: false,
      errors: [
        `Definition document exceeds ${MAX_SHARED_CONTAINER_DEFINITION_DOCUMENT_BYTES} bytes`,
      ],
    };
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['Definition document is not UTF-8 JSON'] };
  }
  const validated = validateSharedContainerDefinitionDocument(
    parsed,
    options,
    credentialFindings,
  );
  if (!validated.ok) return validated;
  if (stableStringify(validated.value) !== text)
    return { ok: false, errors: ['Definition document is not canonical'] };
  return validated;
}
