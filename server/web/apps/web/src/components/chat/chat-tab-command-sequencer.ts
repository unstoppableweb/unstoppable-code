type ChatTabCommand = {
  type: string;
  target?: Record<string, string | undefined>;
  payload: unknown;
};

export type ChatTabCommandSequencer = {
  submit<T>(
    request: ChatTabCommand,
    send: (request: ChatTabCommand) => Promise<T>,
  ): Promise<T>;
};

function chatTabKey(request: ChatTabCommand): string | null {
  const payload = request.payload;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('chatId' in payload) ||
    typeof payload.chatId !== 'string'
  ) {
    return null;
  }
  return JSON.stringify([
    request.target?.workspaceLocalId ?? null,
    request.target?.worktreeLocalId ?? null,
    payload.chatId,
  ]);
}

export function createChatTabCommandSequencer(): ChatTabCommandSequencer {
  const pendingCreates = new Map<string, Promise<void>>();
  return {
    async submit(request, send) {
      if (
        request.type !== 'portal.chat.create_tab' &&
        request.type !== 'portal.chat.close_tab'
      ) {
        return send(request);
      }
      const key = chatTabKey(request);
      if (key === null) return send(request);
      if (request.type === 'portal.chat.close_tab') {
        await pendingCreates.get(key);
        return send(request);
      }
      const creating = send(request);
      const settled = creating.then(
        () => undefined,
        () => undefined,
      );
      pendingCreates.set(key, settled);
      void settled.then(() => {
        if (pendingCreates.get(key) === settled) pendingCreates.delete(key);
      });
      return creating;
    },
  };
}
