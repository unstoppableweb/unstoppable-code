import { basename, dirname } from 'node:path';
import type {
  CanopyCallerDescriptor,
  CanopyInstructionHandler,
  CanopyQueryHandler,
  CoreWorkspaceInstructionsGetResult,
  CoreWorkspaceInstructionsUpdateResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  instructionFileErrorCode,
  mergeMultiRepoGuidance,
  UnsupportedInstructionLayoutError,
  type InstructionFileTarget,
  type MultiRepoGuidanceHeadings,
} from './instruction-files';

export async function readInstructionTarget(
  target: Pick<InstructionFileTarget, 'filePath'>,
  files: { readText(path: string): Promise<string> },
): Promise<string> {
  try {
    return await files.readText(target.filePath);
  } catch (error) {
    if (error instanceof Error && instructionFileErrorCode(error) === 'ENOENT')
      return '';
    throw error;
  }
}

export async function writeInstructionTarget(
  target: Pick<InstructionFileTarget, 'filePath' | 'mirrorPath'>,
  content: string,
  files: {
    ensureDirectory(path: string): Promise<void>;
    writeTarget(
      target: Pick<InstructionFileTarget, 'filePath' | 'mirrorPath'>,
      content: string,
    ): Promise<void>;
  },
): Promise<void> {
  await files.ensureDirectory(dirname(target.filePath));
  await files.writeTarget(target, content);
}

export interface CoreWorkspaceInstructionsHost {
  read(workspaceId: string): Promise<string>;
  write(
    workspaceId: string,
    content: string,
    caller: CanopyCallerDescriptor,
  ): Promise<void>;
  isInvalidWorkspaceId(error: unknown): boolean;
}

export interface CoreWorkspaceInstructionsHandlers {
  queries: {
    'core.workspace.instructions.get': CanopyQueryHandler<
      'core.workspace.instructions.get',
      CanopyHandlerContext
    >;
  };
  instructions: {
    'core.workspace.instructions.update': CanopyInstructionHandler<
      'core.workspace.instructions.update',
      CanopyHandlerContext
    >;
  };
}

function typedError(
  error: unknown,
  host: CoreWorkspaceInstructionsHost,
): unknown {
  const message = error instanceof Error ? error.message.slice(0, 4_096) : '';
  if (message && host.isInvalidWorkspaceId(error))
    return new CanopyOperationError(
      {
        kind: 'invalid_argument',
        code: 'core.workspace.instructions.invalidWorkspaceId',
        message,
        retry: { kind: 'never' },
      },
      error,
    );
  if (message && error instanceof UnsupportedInstructionLayoutError)
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.workspace.instructions.unsupportedLayout',
        message,
        retry: { kind: 'never' },
      },
      error,
    );
  return error;
}

export function createCoreWorkspaceInstructionsHandlers(
  host: CoreWorkspaceInstructionsHost,
): CoreWorkspaceInstructionsHandlers {
  return {
    queries: {
      'core.workspace.instructions.get': async ({
        workspaceId,
      }): Promise<CoreWorkspaceInstructionsGetResult> => {
        try {
          return { content: await host.read(workspaceId) };
        } catch (error) {
          throw typedError(error, host);
        }
      },
    },
    instructions: {
      'core.workspace.instructions.update': async (
        { workspaceId, content, revision },
        context,
      ): Promise<CoreWorkspaceInstructionsUpdateResult> => {
        if (revision !== undefined)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Desktop workspaces do not serve this revision.',
            details: { unsupported: ['revision'], reason: 'unserved' },
            retry: {
              kind: 'after_refresh',
              resource: 'core.runtime.manifest.get',
            },
          });
        try {
          await host.write(workspaceId, content, context.caller);
          return {};
        } catch (error) {
          throw typedError(error, host);
        }
      },
    },
  };
}

export interface InstructionScaffoldPort {
  writeClaudeMd(content: string): Promise<void>;
  ensureAgentsMdAlias(): Promise<void>;
}

export async function scaffoldWorkspaceInstructions(
  input: { readonly content: string; readonly agentsMdAlias: boolean },
  port: InstructionScaffoldPort,
): Promise<void> {
  await port.writeClaudeMd(input.content);
  if (input.agentsMdAlias) await port.ensureAgentsMdAlias();
}

export interface InstructionTargetPort {
  readText(path: string): Promise<string>;
  write(target: InstructionFileTarget, content: string): Promise<void>;
}

export async function regenerateProjectInstructions(
  input: {
    readonly target: InstructionFileTarget | undefined;
    readonly mode: 'replace' | 'update' | 'keep';
    readonly defaultContent: string;
    readonly headings: MultiRepoGuidanceHeadings;
  },
  port: InstructionTargetPort,
): Promise<void> {
  const { target } = input;
  if (!target) return;
  if (!target.exists || input.mode === 'replace') {
    await port.write(target, input.defaultContent);
    return;
  }
  if (input.mode === 'keep') return;
  const current = await port.readText(target.filePath);
  await port.write(
    target,
    mergeMultiRepoGuidance(current, input.defaultContent, input.headings),
  );
}

export async function applyProjectInstructionsChange(
  target: InstructionFileTarget | undefined,
  content: string,
  port: InstructionTargetPort,
): Promise<void> {
  if (!target) return;
  const existing = target.exists ? await port.readText(target.filePath) : '';
  if (existing === content) return;
  await port.write(target, content);
}

export interface WorkspaceRootInstructionsPort {
  resolve(dir: string): Promise<InstructionFileTarget>;
  agentsMdExists(): Promise<boolean>;
  ensureAgentsMdAlias(): Promise<void>;
  restore(
    source: InstructionFileTarget,
    target: InstructionFileTarget,
  ): Promise<void>;
}

export async function restoreWorkspaceRootInstructions(
  input: {
    readonly targetDir: string;
    readonly sourceDir: string;
    readonly restore: boolean;
  },
  port: WorkspaceRootInstructionsPort,
): Promise<void> {
  const existing = await port.resolve(input.targetDir);
  if (existing.exists) {
    if (
      basename(existing.filePath) === 'CLAUDE.md' &&
      !(await port.agentsMdExists())
    ) {
      await port.ensureAgentsMdAlias();
    }
    return;
  }
  if (!input.restore) return;
  const source = await port.resolve(input.sourceDir);
  if (!source.exists) return;
  await port.restore(source, existing);
  if (!existing.aliasPath && basename(source.filePath) === 'CLAUDE.md')
    await port.ensureAgentsMdAlias();
}
