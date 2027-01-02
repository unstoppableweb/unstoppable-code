import { onOneLine } from '@canopy/core-runtime/node/agent/agent-settings/claude-start';

export type CheckCodexSettings = (
  folder: string,
) => Promise<readonly string[] | null>;

export interface CodexSettingsAsk {
  readonly chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly messageId: string;
  readonly folder: string;
  readonly signal: AbortSignal;
}

export interface CodexSettingsHooks {
  readonly checkSettings?: CheckCodexSettings | undefined;
  readonly askForSettings?:
    | ((ask: CodexSettingsAsk) => Promise<boolean>)
    | undefined;
}

const MAX_FILES = 20;

export class CodexSettingsNotAgreedError extends Error {
  deleteCopy: (() => Promise<void>) | undefined;

  constructor(
    readonly folder: string,
    readonly files: readonly string[],
  ) {
    const more = files.length - MAX_FILES;
    super(
      files.length === 0
        ? "Codex wasn't started, because we couldn't check whether this project's Codex settings changed."
        : `Codex wasn't started, because this project's Codex settings changed and nobody has agreed to the change yet: ${[
            ...files.slice(0, MAX_FILES).map(onOneLine),
            ...(more > 0 ? [`and ${String(more)} more`] : []),
          ].join(
            ', ',
          )}. To allow it, open a chat of this project in the app on the computer where the project is.`,
    );
    this.name = 'CodexSettingsNotAgreedError';
  }
}

export async function requireAgreedCodexSettings(
  check: CheckCodexSettings | undefined,
  cwd: string | null | undefined,
): Promise<void> {
  if (!check) return;
  const folder = cwd ?? process.cwd();
  const files = await check(folder).catch((): readonly string[] => []);
  if (files) throw new CodexSettingsNotAgreedError(folder, files);
}

export async function openCodexOnceAgreed<T>(
  open: () => Promise<T>,
  ask: (refused: CodexSettingsNotAgreedError) => Promise<boolean>,
): Promise<T> {
  const copies: (() => Promise<void>)[] = [];
  for (;;) {
    try {
      const opened = await open();
      for (const deleteCopy of copies) void deleteCopy();
      return opened;
    } catch (error) {
      if (!(error instanceof CodexSettingsNotAgreedError)) throw error;
      if (!(await ask(error))) throw error;
      if (error.deleteCopy) copies.push(error.deleteCopy);
    }
  }
}
