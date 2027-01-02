import { basename, win32 } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PATH_START } from '@canopy/core-runtime/node/chat/stored-attachments';
import { normalizeChatTabPluginSelections } from '@canopy/core-runtime/node/preferences/domain';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { withRequiredPipelineEditorSkill } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { parsePluginMentionAbsolutePath } from '@canopy/desktop-shared/lib/plugin-mention';
import type {
  ChatSendMessageRequest,
  ChatTabPluginSelections,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { InitialChatTitleStore } from '../lib/worktree-chat-turn';
import { isWorkflowScopeVisibleNow } from './workflow-scope-access';
import { WorkflowChatSendRefusedError } from './workflow-send-refusal';

export async function workflowPluginsMatch(
  target: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
  selections: ChatTabPluginSelections,
): Promise<boolean | 'busy'> {
  const { projectId, worktreeId } = target;
  if (!isWorkflowScopeVisibleNow(projectId, worktreeId)) return false;
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(target);
  if (read.status === 'unread' && read.busy) return 'busy';
  if (
    read.status !== 'read' ||
    !read.answered.includes('pluginSelections') ||
    read.unreadable.includes('pluginSelections')
  )
    return false;
  const saved = read.stored.pluginSelections;
  if (saved)
    return (
      isWorkflowScopeVisibleNow(projectId, worktreeId) &&
      pluginSelectionsEqual(selections, withRequiredPipelineEditorSkill(saved))
    );
  const { readPreferencesFile } = await import('../lib/preferences-store');
  const { pipelineEditorPluginSelections: defaults } =
    await readPreferencesFile();
  return (
    isWorkflowScopeVisibleNow(projectId, worktreeId) &&
    pluginSelectionsEqual(
      selections,
      normalizeChatTabPluginSelections(
        withRequiredPipelineEditorSkill(defaults),
      ),
    )
  );
}

type WorkflowFiles = Pick<
  ChatSendMessageRequest,
  'attachmentPaths' | 'attachmentPromptContexts' | 'fileReferences'
>;

export async function namedWorkflowFiles<T extends WorkflowFiles>(
  scopeId: string,
  request: T,
): Promise<T> {
  const paths = new Set(request.attachmentPaths ?? []);
  if (
    request.attachmentPromptContexts?.some(
      (context) => !paths.has(context.attachmentPath),
    )
  )
    throw new WorkflowChatSendRefusedError(
      "Couldn't match a file to this message. Attach the file again.",
    );
  if (paths.size) {
    const { resolveWorkflowAttachmentRefs } =
      await import('./workflow-turn-attachments');
    const { getWorkflowAttachmentStore } =
      await import('./workflow-attachments');
    await resolveWorkflowAttachmentRefs(
      scopeId,
      [...paths],
      getWorkflowAttachmentStore(),
    );
  }
  return withNamedFiles(request);
}

function withNamedFiles<T extends WorkflowFiles>(request: T): T {
  const { attachmentPaths, attachmentPromptContexts, fileReferences } = request;
  return {
    ...request,
    ...(attachmentPaths && {
      attachmentPaths: attachmentPaths.map((path) => basename(path)),
    }),
    ...(attachmentPromptContexts && {
      attachmentPromptContexts: attachmentPromptContexts.map((context) => ({
        ...context,
        attachmentPath: basename(context.attachmentPath),
      })),
    }),
    ...(fileReferences && {
      fileReferences: fileReferences.map((reference) => {
        const shown = PATH_START.test(reference.displayPath)
          ? win32.basename(reference.displayPath)
          : reference.displayPath;
        const absolutePath =
          reference.kind === 'plugin' &&
          parsePluginMentionAbsolutePath(reference.absolutePath)
            ? reference.absolutePath
            : shown;
        return { ...reference, displayPath: shown, absolutePath };
      }),
    }),
  };
}

function withAttachmentNames(
  message: PersistedChatMessage,
): PersistedChatMessage {
  const names: unknown = Reflect.get(message, 'workflowAttachments');
  return Array.isArray(names) &&
    names.every((name): name is string => typeof name === 'string')
    ? { ...message, attachmentPaths: names }
    : message;
}

async function readUntitledChat(
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
): Promise<PersistedChatTab | undefined> {
  const { getActiveDesktopRuntimeIfAccepting } =
    await import('../canopy-runtime/desktop-runtime');
  const port = getActiveDesktopRuntimeIfAccepting()?.daemonChatStatePort;
  if (!port) throw new Error('The chat is not reachable now.');
  const { tabsFile } = await port.getState(scope);
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return tab &&
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    !tab.customTitle?.trim() &&
    !tab.description?.trim()
    ? tab
    : undefined;
}

export const hostedWorkflowTitles: InitialChatTitleStore = {
  getInitialChatTitlePrompt: async (scope, chatId) => {
    if (!(await readUntitledChat(scope, chatId))) return null;
    const messages = await readHostedWorkflowTranscript({ ...scope, chatId });
    const first = messages.find(
      ({ role, userMessageSource, parentToolUseId, parentBlockId }) =>
        role === 'user' &&
        !parentToolUseId &&
        !parentBlockId &&
        userMessageSource !== 'deferred_tools_reload' &&
        userMessageSource !== 'immediate_turn_restart',
    );
    return (
      first?.blocks
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('')
        .trim() ?? null
    );
  },
  commitInitialChatTitle: async (scope, chatId, description) => {
    const title = description.trim();
    if (!title || !(await readUntitledChat(scope, chatId))) return false;
    const { dispatchCanonicalChatCommand } = await import('../ipc/chat');
    const { outcome } = await dispatchCanonicalChatCommand({
      schemaVersion: 1,
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      commandId: `chat-title:${chatId}:${randomUUID()}`,
      command: {
        type: 'chat.patch_tab_settings',
        tabId: chatId,
        patch: { description: title },
      },
    });
    return outcome === 'applied';
  },
};

const MAX_REPLAY_BYTES = 2 * 1024 * 1024;

async function readHostedWorkflowTranscript(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<PersistedChatMessage[]> {
  const { getActiveDesktopRuntimeIfAccepting } =
    await import('../canopy-runtime/desktop-runtime');
  const port = getActiveDesktopRuntimeIfAccepting()?.daemonChatStatePort;
  if (!port) throw new Error('The chat history is not reachable now.');
  const { projectId, worktreeId, chatId } = target;
  const messages: PersistedChatMessage[] = [];
  let bytes = 0;
  let before: number | undefined;
  let transcriptRevision: number | undefined;
  do {
    const page = await port.getTranscriptPage({
      projectId,
      worktreeId,
      chatId,
      ...(before !== undefined && { before, transcriptRevision }),
    });
    messages.unshift(...page.messages.map(withAttachmentNames));
    bytes += Buffer.byteLength(JSON.stringify(page.messages), 'utf8');
    if (page.before !== undefined && before !== undefined)
      if (page.before >= before)
        throw new Error('The chat history could not be read.');
    before = page.before;
    transcriptRevision = page.transcriptRevision;
  } while (before !== undefined && bytes < MAX_REPLAY_BYTES);
  return messages;
}
