import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { useChatStore } from '@/stores/chatStore';
import { catchUpStaleChat } from '../stale-catch-up';
import { loadChatTranscriptPage } from '../transcript-pages';
import type { ChatTab } from '../types';

const SCOPE = { projectId: 'project-page-join', worktreeId: 'tree-page-join' };
const KEY = `${SCOPE.projectId}/${SCOPE.worktreeId}`;
const PAGE: TranscriptPage = {
  view: 'turns',
  turns: [],
  messages: [
    {
      id: 'user-1',
      role: 'user',
      timestamp: 1,
      blocks: [{ type: 'text', text: 'hi' }],
    },
  ],
  messageOrdinals: { 'user-1': 0 },
  totalMessages: 1,
  transcriptRevision: 5,
};

interface PageRequest {
  readonly resolve: (page: TranscriptPage) => void;
  readonly reject: (error: Error) => void;
}

function unloadedChat(id: string): ChatTab {
  return {
    id,
    title: id,
    messages: [],
    transcriptLoaded: false,
    status: 'idle',
    error: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    queuedMessages: [],
    planMode: false,
    proposalMode: 'optional',
    thinkingLevel: 'high',
    modelConfig: { thinkingLevel: 'high', speed: 'standard', fastMode: false },
    fastModeExplicit: false,
  };
}

function installPageReads(requests: PageRequest[]): () => void {
  const previous = Object.getOwnPropertyDescriptor(window, 'api');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      chat: {
        getTranscriptPage: (): Promise<TranscriptPage> =>
          new Promise((resolve, reject) => {
            requests.push({ resolve, reject });
          }),
      },
    },
  });
  return () => {
    if (previous) Object.defineProperty(window, 'api', previous);
    else Reflect.deleteProperty(window, 'api');
  };
}

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

export function registerNewestPageJoinSuite(): void {
  describe('CAN-9913: two loads of the newest page of one chat', () => {
    const before = useChatStore.getState();
    let requests: PageRequest[];
    let restoreApi: () => void;

    const show = (chatId: string): typeof SCOPE & { chatId: string } => {
      useChatStore.setState({
        chatStateSync: { [KEY]: { phase: 'live', revision: 1 } },
        worktreeChats: {
          [KEY]: { tabs: [unloadedChat(chatId)], activeTabId: chatId },
        },
      });
      return { ...SCOPE, chatId };
    };
    const shown = (): ChatTab | undefined =>
      useChatStore.getState().worktreeChats[KEY]?.tabs[0];

    beforeEach(() => {
      requests = [];
      restoreApi = installPageReads(requests);
    });
    afterEach(() => {
      useChatStore.setState(before, true);
      restoreApi();
    });

    it('opens a hovered chat with the read the hover started', async () => {
      const chat = show('hovered');
      const hover = catchUpStaleChat(chat, () => Promise.resolve());
      await settle();
      const open = loadChatTranscriptPage(chat);
      await settle();
      for (const request of requests) request.resolve(PAGE);
      await Promise.all([hover, open]);
      expect(requests).toHaveLength(1);
      expect(shown()?.messages.map(({ id }) => id)).toEqual(['user-1']);
    });

    it('reads for itself when the first read fails', async () => {
      const chat = show('refused');
      const hover = catchUpStaleChat(chat, () => Promise.resolve());
      const failed = expect(hover).rejects.toThrow();
      await settle();
      const open = loadChatTranscriptPage(chat);
      await settle();
      requests[0]?.reject(new Error('gone'));
      await failed;
      await settle();
      expect(requests).toHaveLength(2);
      requests[1]?.resolve(PAGE);
      await open;
      expect(shown()?.transcriptLoaded).toBe(true);
    });
  });
}
