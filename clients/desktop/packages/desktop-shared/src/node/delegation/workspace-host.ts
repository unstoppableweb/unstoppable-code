import type {
  SpawnedProcess,
  SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';

export interface DelegationWorkspaceHost {
  gitExecutable(): string | Promise<string>;
  fileHelper(): string;
  spawn(
    options: SpawnOptions,
    onStderr?: (chunk: Buffer) => void,
  ): SpawnedProcess;
  removeReparsePoints(directory: string): Promise<void>;
  warn(message: string, details: Readonly<Record<string, unknown>>): void;
}

let installed: DelegationWorkspaceHost | undefined;

export function configureDelegationWorkspaceHost(
  host: DelegationWorkspaceHost,
): void {
  installed = host;
}

export function delegationWorkspaceHost(): DelegationWorkspaceHost {
  if (!installed)
    throw new Error('Delegated checkouts are not available in this process.');
  return installed;
}
