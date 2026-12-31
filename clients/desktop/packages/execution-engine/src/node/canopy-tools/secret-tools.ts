import {
  REQUEST_SECRETS_DESCRIPTION,
  REQUEST_SECRETS_JSON_SCHEMA,
  requestSecretsInputSchema,
  RUN_WITH_SECRETS_DESCRIPTION,
  RUN_WITH_SECRETS_JSON_SCHEMA,
  runWithSecretsInputSchema,
  WRITE_SECRETS_FILE_DESCRIPTION,
  WRITE_SECRETS_FILE_JSON_SCHEMA,
  writeSecretsFileInputSchema,
  type AgentSecretToolKey,
  type RequestSecretsInput,
  type RunWithSecretsInput,
  type WriteSecretsFileInput,
} from '@canopy/agent-actions/tools/secrets';
import { visiblePath } from '@canopy/protocol/canopy-core';
import type {
  CanopyToolExecutorContext,
  CanopyToolTextResult,
} from './executor-ports';

export class AgentSecretToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentSecretToolError';
  }
}

export class SecretToolUnavailableError extends Error {
  constructor() {
    super('Secret requests are unavailable in this session.');
    this.name = 'SecretToolUnavailableError';
  }
}

export function agentSecretUsePrompt(
  agentName: string,
  use: {
    readonly tool: 'RunWithSecrets' | 'WriteSecretsFile';
    readonly secretNames: readonly string[];
    readonly path?: string;
    readonly cwd?: string;
  },
): { readonly title: string; readonly description: string } {
  const command = use.tool === 'RunWithSecrets';
  const count = use.secretNames.length;
  const place = command ? use.cwd : use.path;
  const named = place === undefined || place === '.' ? '' : visiblePath(place);
  return {
    title: command ? 'Run a command with secrets?' : 'Write a secrets file?',
    description: `${agentName} wants to give ${
      count === 1 ? 'a secret' : `${count} secrets`
    } to ${
      command
        ? `this command${named && `, which runs in the folder ${named}`}`
        : `this file${named && `: ${named}`}`
    }${named ? '' : '.'}`,
  };
}

export function agentSecretUseDenied(message?: string): AgentSecretToolError {
  const said = message?.trim();
  return new AgentSecretToolError(
    said
      ? `The person denied this use of secrets: ${said}`
      : 'The person denied this use of secrets, so nothing ran. Continue without it or stop.',
  );
}

interface SecretCall {
  toolUseId?: string;
  signal?: AbortSignal;
}

export interface CanopySecretToolRuntime {
  requestSecrets?: (
    input: RequestSecretsInput,
    options: SecretCall,
  ) => Promise<unknown>;
  runWithSecrets?: (
    input: RunWithSecretsInput,
    options: SecretCall,
  ) => Promise<unknown>;
  writeSecretsFile?: (
    input: WriteSecretsFileInput,
    options: SecretCall,
  ) => Promise<unknown>;
}

export const CANOPY_SECRET_TOOLS: readonly {
  readonly key: AgentSecretToolKey;
  readonly description: string;
  readonly inputSchema: unknown;
}[] = [
  {
    key: 'request_secrets',
    description: REQUEST_SECRETS_DESCRIPTION,
    inputSchema: REQUEST_SECRETS_JSON_SCHEMA,
  },
  {
    key: 'run_with_secrets',
    description: RUN_WITH_SECRETS_DESCRIPTION,
    inputSchema: RUN_WITH_SECRETS_JSON_SCHEMA,
  },
  {
    key: 'write_secrets_file',
    description: WRITE_SECRETS_FILE_DESCRIPTION,
    inputSchema: WRITE_SECRETS_FILE_JSON_SCHEMA,
  },
];

const UNAVAILABLE: CanopyToolTextResult = {
  isError: true,
  text: JSON.stringify({
    ok: false,
    error: {
      code: 'capability_unavailable',
      message: 'Secret requests are unavailable in this session.',
      retryable: false,
    },
  }),
};

async function execute<Input>(
  name: string,
  schema: {
    safeParse(value: unknown):
      | { success: true; data: Input }
      | {
          success: false;
          error: { issues: Array<{ path: PropertyKey[]; message: string }> };
        };
  },
  rawArgs: unknown,
  run: ((input: Input, options: SecretCall) => Promise<unknown>) | undefined,
  context: CanopyToolExecutorContext | undefined,
  reportError: (error: unknown) => void,
): Promise<CanopyToolTextResult> {
  if (!run) return UNAVAILABLE;
  const parsed = schema.safeParse(rawArgs);
  if (!parsed.success)
    return {
      isError: true,
      text: `Invalid ${name} arguments: ${parsed.error.issues
        .map(
          (issue) =>
            `${issue.path.map(String).join('.') || 'input'}: ${issue.message}`,
        )
        .join('; ')}`,
    };
  try {
    const result = await run(parsed.data, {
      ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    return { text: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof AgentSecretToolError)
      return { isError: true, text: error.message };
    if (error instanceof Error && error.message === 'Window not available')
      return { isError: true, text: error.message };
    if (!(error instanceof SecretToolUnavailableError)) reportError(error);
    return UNAVAILABLE;
  }
}

export function executeCanopySecretTool(
  key: AgentSecretToolKey,
  rawArgs: unknown,
  runtime: CanopySecretToolRuntime,
  context?: CanopyToolExecutorContext,
  reportError: (error: unknown) => void = () => undefined,
): Promise<CanopyToolTextResult> {
  switch (key) {
    case 'request_secrets':
      return execute(
        'RequestSecrets',
        requestSecretsInputSchema,
        rawArgs,
        runtime.requestSecrets,
        context,
        reportError,
      );
    case 'run_with_secrets':
      return execute(
        'RunWithSecrets',
        runWithSecretsInputSchema,
        rawArgs,
        runtime.runWithSecrets,
        context,
        reportError,
      );
    case 'write_secrets_file':
      return execute(
        'WriteSecretsFile',
        writeSecretsFileInputSchema,
        rawArgs,
        runtime.writeSecretsFile,
        context,
        reportError,
      );
  }
}
