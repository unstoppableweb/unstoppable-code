import { readFile } from 'node:fs/promises';
import { BRAND } from '@canopy/brand/current';
import type {
  McpHttpServerConfig,
  Options,
  SdkPluginConfig,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { buildClaudeThinkingOptions } from '@canopy/execution-engine/execution-types';
import {
  clampThinkingLevelForModel,
  requireProviderForModel,
  resolveModelAlias,
  OLLAMA_MODELS,
  initOllamaModels,
  stripOllamaModelPrefix,
  type OllamaModelEntry,
} from '@canopy/execution-engine/model-catalog';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import { buildRtkClaudeHooks } from '@canopy/execution-engine/node/rtk/claude-hooks';
import { CLAUDE_SESSION_TITLE_OPT_OUT_ENV } from '@canopy/execution-engine/node/claude-session-title';
import { getBundledRtkBinaryPath } from '@canopy/execution-engine/pipelines/config-paths';
import {
  claudeNativeMemoryOptions,
  localMemoryEnabledFromEnv,
} from '@canopy/execution-engine/node/lib/native-memory';
import { brandEnvName, getBrandEnv } from '@canopy/execution-engine/brand/env';
import { withoutAgentSecretValues } from '@canopy/execution-engine/lib/agent-secret-values-env';
import {
  describeJsonParseFailure,
  normalizeSingleLine,
  redactStructuredValue,
  redactValues,
  redactValuesUnfiltered,
  withJsonEscapedVariants,
} from '@canopy/execution-engine/lib/redaction';
import { buildCodexPlanModeDeveloperInstructions } from '@canopy/execution-engine/codex-plan-mode';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import {
  filterToClaudeModLaunchPlugins,
  mergeClaudeModAdmissionSettings,
  readClaudeModAdmissionEnvelope,
  type ClaudeModAdmissionLaunch,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { hydrateModelRegistryFromEnv } from '@canopy/execution-engine/builtin-actions/_lib/model-registry';
import { parseThinkingLevelInput } from '@canopy/execution-engine/builtin-actions/_lib/thinking';
import { withStepAgentSettings } from './step-agent-settings';
import { readToolApprovals, withToolApprovals } from './tool-approvals';

export {
  normalizeSingleLine,
  redactNormalizedPreservingFormat,
} from '@canopy/execution-engine/lib/redaction';

function hydrateOllamaModelsFromEnv(): void {
  if (OLLAMA_MODELS.length > 0) {
    return;
  }
  const raw = getBrandEnv(process.env, 'OLLAMA_MODELS');
  if (!raw) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((value) => typeof value === 'string')
    ) {
      return;
    }
    const entries: OllamaModelEntry[] = parsed.map((id) => ({
      id,
      rawModelId: stripOllamaModelPrefix(id),
      label: stripOllamaModelPrefix(id),
    }));
    initOllamaModels(entries);
  } catch {}
}

hydrateModelRegistryFromEnv();
hydrateOllamaModelsFromEnv();

const FATAL_SDK_ERRORS: ReadonlySet<string> = new Set([
  'invalid_request',
  'authentication_failed',
  'billing_error',
]);

export function isFatalSdkEvent(event: unknown): string | undefined {
  const assistantEvent = readRecord(event);
  if (assistantEvent?.type !== 'assistant') return undefined;
  const error = assistantEvent.error;
  if (typeof error === 'string' && FATAL_SDK_ERRORS.has(error)) {
    return error;
  }
  return undefined;
}

export interface ResolvedPromptInput {
  prompt?: string;
  promptFile?: string;
}

export interface ExtractedResult {
  rawText: string;
  structured?: unknown;
}

export interface QueryOptionInput {
  cwd: string;
  maxTurns: number;
  model?: string;
  provider?: 'claude' | 'ollama';
  permissionPreset: PermissionPreset;
  persistSession?: boolean;
  resumeSessionId?: string;
  settingSources?: SettingSource[];
  systemPrompt?: string;
  schema?: Record<string, unknown>;
  thinkingLevel?: StandardThinkingLevel;
  plugins?: SdkPluginConfig[];
  ledgerTools?: PipelineLedgerTools;
}

export type PermissionPreset = 'none' | 'read_only' | 'dangerous_all' | 'plan';

export const READ_ONLY_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'NotebookRead',
  'ToolSearch',
] as const;
const DEFAULT_SETTING_SOURCES: SettingSource[] = ['user', 'project', 'local'];
const PLAN_PROMPT_REQUIREMENT =
  'Make reasonable assumptions grounded in this project to resolve ambiguity. If a blocker prevents an implementation-ready plan, use request_user_input to resolve it. You must always end your turn by providing a proposed plan.';

function isSettingSource(value: string): value is SettingSource {
  return value === 'user' || value === 'project' || value === 'local';
}

export async function resolvePrompt(
  input: ResolvedPromptInput,
): Promise<string> {
  const prompt =
    input.promptFile && input.promptFile.trim().length > 0
      ? await readFile(input.promptFile, 'utf8')
      : (input.prompt ?? '');
  const trimmed = prompt.trim();
  if (!trimmed) {
    throw new Error('agent-prompt requires a non-empty prompt or prompt_file');
  }
  return prompt;
}

export function parseMaxTurns(raw: string | undefined): number {
  if (!raw || raw.trim().length === 0) {
    return 100;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error('max_turns must be a positive integer');
  }

  return parsed;
}

export function parseStructuredSchema(
  raw: string | undefined,
): Record<string, JsonValue> | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      'structured_output_schema must be valid JSON: failed to parse the provided value',
    );
  }
  if (!isJsonObject(parsed)) {
    throw new Error('structured_output_schema must be a JSON object');
  }

  return parsed;
}

export const CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS = 2;

export function appendCodexSchemaInstruction(
  prompt: string,
  schema: Record<string, unknown> | undefined,
): string {
  return schema
    ? `${prompt}\n\nYou MUST respond with ONLY a JSON object matching this schema:\n${JSON.stringify(schema, null, 2)}`
    : prompt;
}

export function buildCodexStructuredOutputRetryPrompt(
  schema: Record<string, unknown>,
  failureMessage: string,
): string {
  return [
    'Your previous response failed JSON Schema validation.',
    '',
    `Validation error: ${failureMessage}`,
    '',
    'Use the original task and context from this thread to try again.',
    'Respond with ONLY a JSON object that satisfies this JSON Schema. Do not include markdown fences or explanatory text.',
    '',
    'JSON Schema:',
    JSON.stringify(schema, null, 2),
  ].join('\n');
}

export function parseStructuredResponseText(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw new SyntaxError(
      `Response was not valid JSON (${describeJsonParseFailure(error)}).`,
    );
  }
}

export function isRetryableCodexStructuredOutputError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return (
    error instanceof SyntaxError ||
    message.includes('structured output') ||
    message.includes('json schema') ||
    message.includes('output schema') ||
    message.includes('schema validation')
  );
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return isJsonObject(value);
}

function isJsonObject(value: unknown): value is Record<string, JsonValue> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(isJsonValue)
  );
}

export function parsePermissionPreset(
  raw: string | undefined,
): PermissionPreset {
  if (!raw || raw.trim().length === 0) {
    return 'none';
  }

  const trimmed = raw.trim();
  switch (trimmed) {
    case 'none':
    case 'read_only':
    case 'dangerous_all':
    case 'plan':
      return trimmed;
    default:
      throw new Error(
        'permission_preset must be one of: none, read_only, dangerous_all, plan',
      );
  }
}

export function applyPlanPromptRequirement(
  prompt: string,
  permissionPreset: PermissionPreset,
): string {
  if (permissionPreset !== 'plan') {
    return prompt;
  }

  return `${prompt}\n\n${PLAN_PROMPT_REQUIREMENT}`;
}

export function validateStructuredOutputInputs(
  permissionPreset: PermissionPreset,
  schema: Record<string, unknown> | undefined,
): void {
  if (permissionPreset === 'plan' && schema !== undefined) {
    throw new Error(
      'structured_output_schema cannot be combined with permission_preset: plan',
    );
  }
}

export function parseThinkingEffort(
  raw: string | undefined,
): StandardThinkingLevel | undefined {
  return parseThinkingLevelInput(raw, { field: 'thinking_effort' });
}

export function parseSettingSources(
  raw: string | undefined,
): SettingSource[] | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }

  const trimmed = raw.trim();
  let values: string[];

  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(
        'setting_sources must be a JSON array of strings or a comma-separated list',
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error('setting_sources JSON value must be an array');
    }
    values = parsed.map((entry) => {
      if (typeof entry !== 'string') {
        throw new Error('setting_sources entries must be strings');
      }
      return entry.trim();
    });
  } else {
    values = trimmed
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  const normalized: SettingSource[] = [];
  for (const value of values) {
    if (!isSettingSource(value)) {
      throw new Error(
        'setting_sources entries must be one of: user, project, local',
      );
    }
    if (!normalized.includes(value)) {
      normalized.push(value);
    }
  }

  return normalized;
}

export function parseClaudeSdkPluginsEnv(
  raw: string | undefined,
): SdkPluginConfig[] | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(
      `${brandEnvName('CLAUDE_SDK_PLUGINS')} is not valid JSON and will be ignored: ${String(error)}\n`,
    );
    return undefined;
  }

  if (!Array.isArray(parsed)) {
    process.stderr.write(
      `${brandEnvName('CLAUDE_SDK_PLUGINS')} must be a JSON array and will be ignored.\n`,
    );
    return undefined;
  }

  const plugins: SdkPluginConfig[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      plugins.push({ type: 'local', path: entry.trim() });
    }
  }

  return plugins.length > 0 ? plugins : undefined;
}

export interface PipelineLedgerTools {
  readonly mcpServers: Record<string, McpHttpServerConfig>;
  readonly allowedTools: readonly string[];
  readonly instructions: string;
}

function readRecordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function parseLedgerMcpServer(value: unknown): McpHttpServerConfig | undefined {
  const server = readRecordValue(value);
  const headers = readRecordValue(server?.headers);
  if (
    server?.type !== 'http' ||
    typeof server.url !== 'string' ||
    headers === undefined ||
    !Object.values(headers).every((header) => typeof header === 'string')
  ) {
    return undefined;
  }
  const stringHeaders: Record<string, string> = {};
  for (const [name, header] of Object.entries(headers)) {
    if (typeof header === 'string') stringHeaders[name] = header;
  }
  return {
    type: 'http',
    url: server.url,
    headers: stringHeaders,
    ...(typeof server.timeout === 'number' ? { timeout: server.timeout } : {}),
    ...(server.alwaysLoad === true ? { alwaysLoad: true } : {}),
  };
}

export function parsePipelineLedgerToolsEnv(
  raw: string | undefined,
): PipelineLedgerTools | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const warn = (): undefined => {
    process.stderr.write(
      `${brandEnvName('PIPELINE_LEDGER_TOOLS')} is malformed; the Feed tools are not available to this step.\n`,
    );
    return undefined;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return warn();
  }
  const record = readRecordValue(parsed);
  const servers = readRecordValue(record?.mcpServers);
  if (
    record === undefined ||
    servers === undefined ||
    !Array.isArray(record.allowedTools) ||
    typeof record.instructions !== 'string'
  ) {
    return warn();
  }
  const mcpServers: Record<string, McpHttpServerConfig> = {};
  for (const [name, value] of Object.entries(servers)) {
    const server = parseLedgerMcpServer(value);
    if (server === undefined) return warn();
    mcpServers[name] = server;
  }
  const allowedTools: string[] = [];
  for (const tool of record.allowedTools) {
    if (typeof tool !== 'string' || tool.length === 0) return warn();
    allowedTools.push(tool);
  }
  if (Object.keys(mcpServers).length === 0) return warn();
  return { mcpServers, allowedTools, instructions: record.instructions };
}

export function readPipelineLedgerTools(
  env: NodeJS.ProcessEnv,
): PipelineLedgerTools | undefined {
  return parsePipelineLedgerToolsEnv(getBrandEnv(env, 'PIPELINE_LEDGER_TOOLS'));
}

export function parseAgentSecretValuesEnv(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `${brandEnvName('AGENT_SECRET_VALUES')} was set but could not be parsed as JSON; refusing to run without secret redaction.`,
    );
  }

  if (
    !Array.isArray(parsed) ||
    !parsed.every((value) => typeof value === 'string')
  ) {
    throw new Error(
      `${brandEnvName('AGENT_SECRET_VALUES')} was set but was not a JSON array of strings; refusing to run without secret redaction.`,
    );
  }

  return parsed;
}

export function parseBooleanInput(
  raw: string | undefined,
  fieldName: string,
  defaultValue: boolean,
): boolean {
  if (!raw || raw.trim().length === 0) {
    return defaultValue;
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }

  throw new Error(`${fieldName} must be "true", "false", "1", or "0" when set`);
}

export function parseSessionId(raw: string | undefined): string {
  if (!raw || raw.trim().length === 0) {
    throw new Error('session_id is required');
  }

  return raw.trim();
}

export function redactNormalizedText(
  text: string,
  secretValues: readonly string[],
): string {
  const eligible = withJsonEscapedVariants(
    Array.from(new Set(secretValues.filter((value) => value.length >= 6))),
  );
  if (eligible.length === 0) {
    return normalizeSingleLine(text);
  }
  const expandedValues = Array.from(
    new Set([
      ...eligible,
      ...eligible
        .map((value) => normalizeSingleLine(value))
        .filter((value) => value.length > 0),
    ]),
  ).sort((left, right) => right.length - left.length);
  return redactValuesUnfiltered(normalizeSingleLine(text), expandedValues);
}

function redactNormalizedTextIfMatched(
  text: string,
  secretValues: readonly string[],
): string {
  const eligible = withJsonEscapedVariants(
    Array.from(new Set(secretValues.filter((value) => value.length >= 6))),
  );
  if (eligible.length === 0) return text;
  const expandedValues = [
    ...eligible,
    ...eligible
      .map((value) => normalizeSingleLine(value))
      .filter((value) => value.length > 0),
  ];
  const normalized = normalizeSingleLine(text);
  const matched = expandedValues.some((value) => normalized.includes(value));
  return matched ? redactNormalizedText(text, secretValues) : text;
}

export function redactedFiniteNumber(
  value: unknown,
  secretValues: readonly string[],
): number {
  const supplied = value ?? 0;
  const suppliedText =
    typeof supplied === 'string' ||
    typeof supplied === 'number' ||
    typeof supplied === 'boolean' ||
    typeof supplied === 'bigint'
      ? String(supplied)
      : undefined;
  const coerced = Number(supplied);
  const finite = Number.isFinite(coerced) ? coerced : 0;
  for (const text of [suppliedText, String(finite)]) {
    if (text === undefined) continue;
    if (redactNormalizedTextIfMatched(text, secretValues) !== text) return 0;
  }
  return finite;
}

export function redactNormalizedStructuredValue(
  value: unknown,
  secretValues: readonly string[],
): unknown {
  if (value === undefined) return undefined;
  const values = Array.from(
    new Set(secretValues.filter((candidate) => candidate.length >= 6)),
  );
  if (values.length === 0) return value;
  return redactNormalizedStructuredNode(value, values);
}

function redactNormalizedStructuredNode(
  node: unknown,
  values: readonly string[],
): unknown {
  if (typeof node === 'string') {
    return redactNormalizedTextIfMatched(node, values);
  }
  if (typeof node === 'number') {
    const text = String(node);
    const masked = redactValues(text, values);
    return masked === text ? node : masked;
  }
  if (Array.isArray(node)) {
    return node.map((item) => redactNormalizedStructuredNode(item, values));
  }
  if (node !== null && typeof node === 'object') {
    const original = Object.entries(node);
    const reserved = new Set<string>(
      original
        .map(([key]) => key)
        .filter((key) => redactValues(key, values) === key),
    );
    const nextSuffix = new Map<string, number>();
    const entries: [string, unknown][] = [];
    for (const [key, entryValue] of original) {
      const candidateKey = redactValues(key, values);
      let redactedKey = candidateKey;
      if (candidateKey !== key) {
        let suffix = nextSuffix.get(candidateKey) ?? 1;
        while (reserved.has(redactedKey)) {
          redactedKey = `${candidateKey}__${suffix}`;
          suffix += 1;
        }
        nextSuffix.set(candidateKey, suffix);
        reserved.add(redactedKey);
      }
      entries.push([
        redactedKey,
        redactNormalizedStructuredNode(entryValue, values),
      ]);
    }
    return Object.fromEntries(entries);
  }
  return node;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readContentBlocks(event: Record<string, unknown>): unknown[] {
  const message = readRecord(event.message);
  const content = message?.content ?? event.content;
  return Array.isArray(content) ? content : [];
}

export function extractClaudeProposedPlanFromJsonl(
  jsonl: string,
): string | undefined {
  let proposedPlan: string | undefined;
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const event = readRecord(parsed);
    if (!event || event.type !== 'assistant') {
      continue;
    }

    for (const block of readContentBlocks(event)) {
      const record = readRecord(block);
      if (record?.type !== 'tool_use' || record.name !== 'ExitPlanMode') {
        continue;
      }
      const input = readRecord(record.input);
      if (typeof input?.plan === 'string' && input.plan.trim().length > 0) {
        proposedPlan = input.plan;
      }
    }
  }

  return proposedPlan;
}

function isRtkEnabledFromEnv(): boolean {
  return getBrandEnv(process.env, 'PREF_RTK_ENABLED') !== 'false';
}

function isClaudeWorkerStrictMcpFromEnv(): boolean {
  return getBrandEnv(process.env, 'PIPELINE_CLAUDE_STRICT_MCP') === '1';
}

const CLAUDE_WORKER_MANAGED_SETTINGS_GUARD = {
  permissions: { deny: ['Bash(canopy-never-matches-7f3a)'] },
} as const;

function resolveClaudeModAdmissionLaunch(
  input: QueryOptionInput,
): ClaudeModAdmissionLaunch | undefined {
  return readClaudeModAdmissionEnvelope(
    getBrandEnv(process.env, 'CLAUDE_MOD_ADMISSION'),
    {
      cwd: input.cwd,
      settingSources: input.settingSources ?? DEFAULT_SETTING_SOURCES,
    },
  );
}

export function buildQueryOptions(input: QueryOptionInput): Options {
  const claudeWorkerStrictMcp = isClaudeWorkerStrictMcpFromEnv();
  if (claudeWorkerStrictMcp && input.permissionPreset !== 'dangerous_all') {
    throw new Error(
      `Couldn't start this Claude step because Claude terminal workers are off. In Settings > Providers > Claude, set Workflow steps to ${BRAND.displayName}, or give the step full access (permission_preset: dangerous_all).`,
    );
  }
  const claudeModAdmission = resolveClaudeModAdmissionLaunch(input);
  const ledgerTools =
    input.permissionPreset === 'plan' ? undefined : input.ledgerTools;
  const ledgerAllowedTools = ledgerTools?.allowedTools ?? [];
  const permissionOptions =
    input.permissionPreset === 'read_only'
      ? {
          tools: [...READ_ONLY_TOOLS],
          allowedTools: [...READ_ONLY_TOOLS, ...ledgerAllowedTools],
        }
      : input.permissionPreset === 'dangerous_all'
        ? {
            tools: {
              type: 'preset' as const,
              preset: 'claude_code' as const,
            },
            permissionMode: 'bypassPermissions' as const,
            allowDangerouslySkipPermissions: true,
          }
        : input.permissionPreset === 'plan'
          ? {
              permissionMode: 'plan' as const,
            }
          : {
              tools: [],
              strictMcpConfig: true,
              ...(ledgerAllowedTools.length > 0
                ? { allowedTools: [...ledgerAllowedTools] }
                : {}),
            };
  const systemPrompt =
    [input.systemPrompt, ledgerTools?.instructions]
      .filter((part): part is string => Boolean(part))
      .join('\n\n') || undefined;
  const rtkHooks =
    (input.provider ?? 'claude') === 'claude' && isRtkEnabledFromEnv()
      ? buildRtkClaudeHooks({
          rtkBinaryPath: getBundledRtkBinaryPath(),
          cwd: input.cwd,
          env: withoutAgentSecretValues(process.env),
        })
      : undefined;
  const thinkingOptions = input.thinkingLevel
    ? buildClaudeThinkingOptions(
        clampThinkingLevelForModel(input.thinkingLevel, input.model),
      )
    : undefined;
  const nativeMemoryOptions = claudeNativeMemoryOptions(
    localMemoryEnabledFromEnv(),
    thinkingOptions?.settings,
  );
  const mergedAdmissionSettings = claudeModAdmission?.settings
    ? mergeClaudeModAdmissionSettings(
        nativeMemoryOptions.settings ?? {},
        claudeModAdmission.settings,
      )
    : undefined;

  const options: Options = {
    cwd: input.cwd,
    env: {
      ...withoutAgentSecretValues(process.env),
      ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV,
    },
    maxTurns: input.maxTurns,
    persistSession: input.persistSession ?? false,
    sandbox: {
      ripgrep: {
        command:
          getBrandEnv(process.env, 'RG_BINARY_PATH') ??
          process.env.RG_EXECUTABLE ??
          'rg',
      },
    },
    pathToClaudeCodeExecutable:
      getBrandEnv(process.env, 'CLAUDE_BINARY_PATH') ??
      process.env.CLAUDE_CODE_EXECUTABLE ??
      'claude',
    settingSources: input.settingSources ?? DEFAULT_SETTING_SOURCES,
    ...permissionOptions,
    ...(claudeWorkerStrictMcp
      ? {
          strictMcpConfig: true,
          disallowedTools: ['ScheduleWakeup'],
          managedSettings: {
            permissions: {
              deny: [...CLAUDE_WORKER_MANAGED_SETTINGS_GUARD.permissions.deny],
            },
          },
        }
      : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(thinkingOptions ?? {}),
    ...nativeMemoryOptions,
    ...(mergedAdmissionSettings ? { settings: mergedAdmissionSettings } : {}),
    ...(input.resumeSessionId ? { resume: input.resumeSessionId } : {}),
    ...(systemPrompt
      ? {
          systemPrompt: {
            type: 'preset' as const,
            preset: 'claude_code' as const,
            append: systemPrompt,
          },
        }
      : {}),
    ...(input.schema
      ? {
          outputFormat: {
            type: 'json_schema' as const,
            schema: input.schema,
          },
        }
      : {}),
    ...(rtkHooks ? { hooks: rtkHooks } : {}),
    ...(input.plugins
      ? {
          plugins: claudeModAdmission
            ? filterToClaudeModLaunchPlugins(input.plugins, claudeModAdmission)
            : input.plugins,
        }
      : {}),
    ...(ledgerTools ? { mcpServers: { ...ledgerTools.mcpServers } } : {}),
  };
  const approvals = readToolApprovals(process.env);
  return withStepAgentSettings(
    approvals ? withToolApprovals(options, approvals) : options,
  );
}

function parseJsonResult(rawText: string): unknown {
  const candidate =
    rawText.match(/```(?:json)?\s*\n?([\s\S]*?)```/)?.[1]?.trim() ??
    rawText.trim();
  if (!candidate) {
    return undefined;
  }

  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return undefined;
  }
}

function extractStructuredToolInput(events: unknown[]): unknown {
  for (let eventIndex = events.length - 1; eventIndex >= 0; eventIndex -= 1) {
    const event = readRecord(events[eventIndex]);
    if (event?.type !== 'assistant') {
      continue;
    }

    const message = readRecord(event.message);
    const contentCandidate = message?.content;
    if (!isUnknownArray(contentCandidate)) {
      continue;
    }

    const content = contentCandidate;
    for (let index = content.length - 1; index >= 0; index -= 1) {
      const block = content[index];
      if (!block || typeof block !== 'object') {
        continue;
      }

      const maybeToolUse = block as {
        input?: unknown;
        name?: unknown;
        type?: unknown;
      };
      if (
        maybeToolUse.type === 'tool_use' &&
        maybeToolUse.name === 'StructuredOutput'
      ) {
        return maybeToolUse.input;
      }
    }
  }

  return undefined;
}

function isErrorResult(result: Record<string, unknown>): boolean {
  return result.is_error === true;
}

function isSuccessResult(result: Record<string, unknown>): boolean {
  return result.is_error === false;
}

function formatResultError(result: Record<string, unknown>): string {
  const messages = Array.isArray(result.errors)
    ? result.errors
        .filter((error): error is string => typeof error === 'string')
        .join('; ')
        .trim()
    : '';
  const subtype = typeof result.subtype === 'string' ? result.subtype : 'error';
  return messages.length > 0
    ? `Claude query failed (${subtype}): ${messages}`
    : `Claude query failed (${subtype})`;
}

export function extractFinalResult(
  events: unknown[],
  expectStructured: boolean,
): ExtractedResult {
  let result: Record<string, unknown> | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = readRecord(events[index]);
    if (event?.type === 'result') {
      result = event;
      break;
    }
  }

  if (!result) {
    throw new Error('Claude SDK stream ended without a terminal result event');
  }

  if (isErrorResult(result)) {
    throw new Error(formatResultError(result));
  }

  if (!isSuccessResult(result)) {
    throw new Error('Claude query failed with an unknown result state');
  }

  const rawText = readString(result, 'result');
  const structured =
    result.structured_output ??
    extractStructuredToolInput(events) ??
    parseJsonResult(rawText);

  if (expectStructured && structured === undefined) {
    throw new Error('Claude query did not return structured output');
  }

  return { rawText, structured };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

export function extractClaudeProposedPlan(
  events: unknown[],
): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const assistantEvent: unknown = events[index];
    if (
      !isObjectRecord(assistantEvent) ||
      assistantEvent.type !== 'assistant'
    ) {
      continue;
    }

    const message = assistantEvent.message;
    if (!isObjectRecord(message)) {
      continue;
    }

    const content = message.content;
    if (!isUnknownArray(content)) {
      continue;
    }

    for (let index = content.length - 1; index >= 0; index -= 1) {
      const block = content[index];
      if (!isObjectRecord(block)) {
        continue;
      }

      const toolName = typeof block.name === 'string' ? block.name : undefined;
      if (block.type !== 'tool_use' || toolName !== 'ExitPlanMode') {
        continue;
      }

      const input = isObjectRecord(block.input) ? block.input : undefined;
      const plan = typeof input?.plan === 'string' ? input.plan.trim() : '';
      if (plan.length > 0) {
        return plan;
      }
    }
  }

  return undefined;
}

interface SyntheticClaudeTerminalResult {
  type: 'result';
  subtype: 'success';
  is_error: false;
  result: string;
  session_id: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
    reasoning_output_tokens: number;
  };
  total_cost_usd?: number;
}

interface ClaudeTerminalChatMessage {
  type: 'assistant' | 'user';
  message: Record<string, unknown>;
  session_id: string;
}

export function serializeTranscript(
  events: unknown[],
  secretValues: readonly string[] = [],
): string {
  if (events.length === 0) {
    return '';
  }

  return `${events
    .map((event) =>
      JSON.stringify(
        secretValues.length === 0
          ? event
          : redactStructuredValue(event, secretValues),
      ),
    )
    .join('\n')}\n`;
}

function readString(value: Record<string, unknown>, key: string): string {
  const candidate = value[key];
  return typeof candidate === 'string' ? candidate : '';
}

function normalizeClaudeTerminalEventToSdkMessage(
  event: unknown,
): Record<string, unknown> | ClaudeTerminalChatMessage | undefined {
  const record = readRecord(event);
  if (!record) {
    return undefined;
  }

  if (record.type === 'system') {
    return {
      type: 'system',
      subtype: readString(record, 'subtype'),
      session_id:
        readString(record, 'session_id') || readString(record, 'sessionId'),
      cwd: readString(record, 'cwd'),
      tools: Array.isArray(record.tools) ? (record.tools as string[]) : [],
      mcp_servers: Array.isArray(record.mcp_servers)
        ? (record.mcp_servers as { name: string; status: string }[])
        : [],
      model: readString(record, 'model'),
      permissionMode: readString(record, 'permissionMode'),
      apiKeySource: readString(record, 'apiKeySource'),
    };
  }

  if (record.type === 'assistant' || record.type === 'user') {
    const message = readRecord(record.message);
    if (!message) {
      return undefined;
    }
    return {
      type: record.type,
      message,
      session_id:
        readString(record, 'session_id') || readString(record, 'sessionId'),
    };
  }

  return undefined;
}

export function normalizeClaudeTerminalTranscriptToSdkJsonl(
  events: unknown[],
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    reasoningOutputTokens?: number;
    totalCostUsd?: number;
  },
  finalText: string,
): string {
  const normalized: unknown[] = [];
  for (const event of events) {
    const normalizedEvent = normalizeClaudeTerminalEventToSdkMessage(event);
    if (normalizedEvent !== undefined) {
      normalized.push(normalizedEvent);
    }
  }

  const resultEvent: SyntheticClaudeTerminalResult = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: finalText,
    session_id: '',
    usage: {
      input_tokens: usage.inputTokens ?? 0,
      output_tokens: usage.outputTokens ?? 0,
      cache_read_input_tokens: usage.cacheReadInputTokens ?? 0,
      cache_creation_input_tokens: usage.cacheCreationInputTokens ?? 0,
      reasoning_output_tokens: usage.reasoningOutputTokens ?? 0,
    },
    ...(typeof usage.totalCostUsd === 'number'
      ? { total_cost_usd: usage.totalCostUsd }
      : {}),
  };
  normalized.push(resultEvent);

  return serializeTranscript(normalized);
}

export function extractClaudeSessionId(events: unknown[]): string {
  for (const event of events) {
    const record = readRecord(event);
    if (record?.type !== 'system') {
      continue;
    }

    const sessionId = readString(record, 'session_id');
    if (sessionId.trim().length > 0) {
      return sessionId;
    }
  }

  throw new Error('Claude SDK stream ended without a session ID');
}
export function getModelProviderInput(
  model: string | undefined,
): 'claude' | 'codex' | 'ollama' {
  if (!model) {
    return 'claude';
  }
  const provider = requireProviderForModel(resolveModelAlias(model));
  if (provider === 'cursor')
    throw new Error('Cursor is not available in this action.');
  if (provider === 'opencode')
    throw new Error('OpenCode is not available in this action.');
  if (provider === 'antigravity')
    throw new Error(
      'Google subscription models are not available for pipeline steps.',
    );
  if (provider === 'copilot')
    throw new Error('Copilot is not available in this action.');
  return provider;
}

export function buildCodexSystemPrompt(
  systemPrompt: string | undefined,
  permissionPreset: PermissionPreset,
): string | undefined {
  if (permissionPreset !== 'plan') {
    return systemPrompt;
  }

  const planModeInstructions =
    buildCodexPlanModeDeveloperInstructions('required');
  return systemPrompt
    ? `${planModeInstructions}\n\n${systemPrompt}`
    : planModeInstructions;
}

export function buildCodexPrompt(
  prompt: string,
  systemPrompt?: string,
): string {
  if (systemPrompt) {
    return `${systemPrompt}\n\n${prompt}`;
  }
  return prompt;
}
