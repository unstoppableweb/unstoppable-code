import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface CursorForkedTab {
  readonly id: string;
  readonly forkedFrom?: { readonly continuedFromProvider?: string };
}

export interface CursorForkWorkspace {
  readChatTabsFile(
    projectId: string,
    worktreeId: string,
    options?: {
      readonly chatIds?: readonly string[];
      readonly fullTranscript?: boolean;
    },
  ): Promise<{
    readonly tabs: readonly CursorForkedTab[];
  }>;
  buildTranscriptForkPrompt(
    tab: CursorForkedTab,
    providerLabel: 'Cursor' | 'Copilot' | 'Google',
    userMessageId?: string,
  ): string;
}

export class CursorForkContext {
  private deliveredSessionId: string | undefined;
  private pendingSessionId: string | undefined;

  constructor(
    private readonly scope: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    },
    private readonly workspace: CursorForkWorkspace,
  ) {}

  async prompt(
    profile: string,
    sessionId: string,
    userMessageId?: string,
  ): Promise<string> {
    if (this.deliveredSessionId === sessionId) return '';
    try {
      if (
        (await readFile(join(profile, 'fork-context-delivered'), 'utf8')) ===
        sessionId
      ) {
        this.deliveredSessionId = sessionId;
        return '';
      }
    } catch (error) {
      if (!(
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        throw error;
    }
    const uncertainDelivery = (): Error =>
      new Error(
        'Delivery of this fork context could not be confirmed. Create a new fork to continue.',
      );
    if (this.pendingSessionId !== undefined) throw uncertainDelivery();
    try {
      await readFile(join(profile, 'fork-context-pending'), 'utf8');
      throw uncertainDelivery();
    } catch (error) {
      if (!(
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        throw error;
    }
    const { tabs } = await this.workspace.readChatTabsFile(
      this.scope.projectId,
      this.scope.worktreeId,
      { chatIds: [this.scope.chatId] },
    );
    const fork = tabs.find(({ id }) => id === this.scope.chatId)?.forkedFrom;
    if (!fork || fork.continuedFromProvider) {
      this.deliveredSessionId = sessionId;
      return '';
    }
    const file = await this.workspace.readChatTabsFile(
      this.scope.projectId,
      this.scope.worktreeId,
      { chatIds: [this.scope.chatId], fullTranscript: true },
    );
    const tab = file.tabs.find(
      (candidate) => candidate.id === this.scope.chatId,
    );
    const prompt = tab
      ? this.workspace.buildTranscriptForkPrompt(tab, 'Cursor', userMessageId)
      : '';
    if (!prompt) this.deliveredSessionId = sessionId;
    else {
      await writeFile(join(profile, 'fork-context-pending'), sessionId, {
        mode: 0o600,
        flush: true,
      });
      this.pendingSessionId = sessionId;
    }
    return prompt;
  }

  async delivered(profile: string, sessionId: string): Promise<void> {
    await writeFile(join(profile, 'fork-context-delivered'), sessionId, {
      mode: 0o600,
    });
    this.deliveredSessionId = sessionId;
    this.pendingSessionId = undefined;
    await rm(join(profile, 'fork-context-pending'), { force: true });
  }
}
