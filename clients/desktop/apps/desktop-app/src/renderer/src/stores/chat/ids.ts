let tabCounter = 0;

export function nextTabId(): string {
  return `chat-${++tabCounter}-${Date.now()}`;
}

let messageCounter = 0;

export function nextMsgId(): string {
  return `msg-${++messageCounter}-${Date.now()}`;
}

let composerRunId: string | undefined;
const createdHere = new Map<string, string>();

export function setComposerRunId(runId: string | undefined): void {
  composerRunId = runId;
}

export function newComposerMessageId(id = nextMsgId()): string {
  if (composerRunId) {
    createdHere.set(id, composerRunId);
    const [oldest] = createdHere.keys();
    if (createdHere.size > 4096 && oldest !== undefined)
      createdHere.delete(oldest);
  }
  return id;
}

export function composerRunFor(id: string): { composerRunId?: string } {
  const run = createdHere.get(id);
  return run ? { composerRunId: run } : {};
}
