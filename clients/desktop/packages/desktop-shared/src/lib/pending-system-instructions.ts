import type { PendingSystemInstruction } from '../types';

const RESERVED_SYSTEM_INSTRUCTION_CLOSE = '</system_instruction>';
const WORKTREE_RELOCATION_INSTRUCTION_ID = 'worktree-relocation';

export function withWorktreeRelocationInstruction(
  instructions: PendingSystemInstruction[] | undefined,
  sourceCwd: string,
  destinationCwd: string,
  branchContext?: {
    sourceBranch?: string;
    otherRepository?: true;
  },
): PendingSystemInstruction[] {
  const retained = (instructions ?? []).filter(
    (instruction) =>
      instruction.id !== WORKTREE_RELOCATION_INSTRUCTION_ID &&
      (!branchContext || instruction.id !== 'independent-agent-start'),
  );
  if (sourceCwd === destinationCwd) return retained;

  return [
    ...retained,
    {
      id: WORKTREE_RELOCATION_INSTRUCTION_ID,
      text: sanitizeSystemInstructionText(
        [
          ...(branchContext
            ? [
                'This conversation is now a forked chat in a fresh branch and working directory.',
                `New working directory: ${JSON.stringify(destinationCwd)}.`,
                `Originating worktree location: ${JSON.stringify(sourceCwd)}.`,
                `Originating branch: ${branchContext.sourceBranch ? JSON.stringify(branchContext.sourceBranch) : 'unavailable'}.`,
                'Use the originating worktree and branch only for read-only reference. Limit all changes to the new working directory; do not edit files, commit, switch branches, or perform other mutating operations in the originating worktree.',
              ]
            : []),
          `This conversation moved from the working directory at ${JSON.stringify(sourceCwd)} into ${JSON.stringify(destinationCwd)}.`,
          `The current working directory and project root are now ${JSON.stringify(destinationCwd)}.`,
          branchContext?.otherRepository
            ? `Absolute paths under ${JSON.stringify(sourceCwd)} in earlier messages or compacted context belong to another repository; treat them as historical references only.`
            : `Treat absolute paths under ${JSON.stringify(sourceCwd)} in earlier messages or compacted context as historical references and rewrite them to the equivalent path under ${JSON.stringify(destinationCwd)} before acting.`,
          'Do not report or use the source directory as the current working directory.',
        ].join(' '),
      ),
    },
  ];
}

export function sanitizeSystemInstructionText(text: string): string {
  return text.replace(
    /<\/system_instruction>/gi,
    '[reserved-delimiter-removed]',
  );
}

export function formatPendingSystemInstructionBlock(
  instructions: PendingSystemInstruction[] | undefined,
): string {
  const texts = (instructions ?? [])
    .map((instruction) => instruction.text.trim())
    .filter(
      (text) =>
        text.length > 0 &&
        !text.toLowerCase().includes(RESERVED_SYSTEM_INSTRUCTION_CLOSE),
    );

  return texts.length > 0
    ? ['<system_instruction>', ...texts, '</system_instruction>'].join('\n')
    : '';
}
