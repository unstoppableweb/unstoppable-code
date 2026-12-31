import { readFile } from 'node:fs/promises';
import {
  buildRouterModelRequest,
  HOST_HELPER_MODEL_RESULT_ENV,
  parseHostHelperModelResult,
  parseRouterRoutes,
} from '@canopy/execution-engine/builtin-actions/_lib/host-helper-model';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { query as claudeQuery } from '@anthropic-ai/claude-agent-sdk';
import {
  buildPipelinePromptRecord,
  buildPipelineSystemPromptRecord,
  createTranscriptCapture,
} from '../_lib/agent-transcript';
import { withClaudeSessionStartupTimeout } from '../_lib/agent-session-startup';
import { runWithActionEnvironment } from '../_lib/action-env';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { setOutput, setOutputPathOrWriteFile } from '../_lib/output';
import {
  buildQueryOptions,
  extractFinalResult,
  parseAgentSecretValuesEnv,
  parseMaxTurns,
  parsePermissionPreset,
  redactNormalizedText,
  redactedFiniteNumber,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';

async function resolveText(
  text: string | undefined,
  textFile: string | undefined,
): Promise<string> {
  const resolved =
    textFile && textFile.trim().length > 0
      ? await readFile(textFile, 'utf8')
      : (text ?? '');
  if (!resolved.trim()) {
    throw new Error('router requires a non-empty text or text_file');
  }
  return resolved;
}

export async function runRouterAction(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await runWithActionEnvironment(env, async (): Promise<void> => {
    const secretValues = parseAgentSecretValuesEnv(
      getBrandEnv(env, 'AGENT_SECRET_VALUES'),
    );
    const text = await resolveText(env.INPUT_TEXT, env.INPUT_TEXT_FILE);
    const routes = parseRouterRoutes(env.INPUT_ROUTES);
    const requestedMaxTurns = parseMaxTurns(env.INPUT_MAX_TURNS);
    const permissionPreset = parsePermissionPreset(env.INPUT_PERMISSION_PRESET);
    const hostResultFile = getBrandEnv(env, HOST_HELPER_MODEL_RESULT_ENV);
    if (hostResultFile) {
      const hostResult = parseHostHelperModelResult(
        await readFile(hostResultFile, 'utf8'),
      );
      const structured = hostResult.structured;
      if (
        typeof structured !== 'object' ||
        structured === null ||
        Array.isArray(structured)
      )
        throw new Error('router did not receive structured output.');
      writeRouterOutputs(hostResult.structured, secretValues, env, '');
      return;
    }
    const { prompt, schema } = buildRouterModelRequest({
      text,
      routes,
      criteria: env.INPUT_CRITERIA,
    });

    const queryResult = claudeQuery({
      prompt,
      options: buildQueryOptions({
        cwd: process.cwd(),
        maxTurns: Math.max(requestedMaxTurns, 2),
        model: env.INPUT_MODEL,
        permissionPreset,
        systemPrompt: env.INPUT_SYSTEM_PROMPT,
        schema,
      }),
    });
    const transcript = createTranscriptCapture(secretValues);
    transcript.emitRecord(
      buildPipelinePromptRecord({
        provider: 'claude',
        originalText: prompt,
      }),
    );
    const systemPromptRecord = buildPipelineSystemPromptRecord(
      'claude',
      env.INPUT_SYSTEM_PROMPT,
    );
    if (systemPromptRecord) {
      transcript.emitRecord(systemPromptRecord);
    }

    const events: SDKMessage[] = [];
    for await (const event of withClaudeSessionStartupTimeout(
      queryResult,
      env,
      'router',
    )) {
      transcript.emitRecord(event);
      events.push(event);
    }

    const result = extractFinalResult(events, true);
    writeRouterOutputs(
      result.structured,
      secretValues,
      env,
      transcript.serialize(),
    );
  });
}

function fieldText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return String(value);
  return JSON.stringify(value);
}

function writeRouterOutputs(
  structured: unknown,
  secretValues: readonly string[],
  env: NodeJS.ProcessEnv,
  transcriptText: string,
): void {
  const parsed: Record<string, unknown> =
    typeof structured === 'object' &&
    structured !== null &&
    !Array.isArray(structured)
      ? Object.fromEntries(Object.entries(structured))
      : {};

  setOutput(
    'route',
    redactNormalizedText(fieldText(parsed.route), secretValues),
  );
  setOutput(
    'confidence',
    String(redactedFiniteNumber(parsed.confidence, secretValues)),
  );
  setOutput(
    'reasoning',
    redactNormalizedText(fieldText(parsed.reasoning), secretValues),
  );
  setOutputPathOrWriteFile(
    'transcript_file',
    getBrandEnv(env, 'LOG_FILE'),
    'router-transcript.jsonl',
    transcriptText,
  );
}
