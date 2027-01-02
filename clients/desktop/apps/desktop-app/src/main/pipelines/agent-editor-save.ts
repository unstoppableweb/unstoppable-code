import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';

const AGENT_EDITOR_SAVE_WINDOW_MS = 60_000;
const MAX_REMEMBERED_REQUESTS = 100;

const requests = new Map<
  string,
  { readonly author: PipelineAgentAuthor; readonly until: number }
>();

export function noteAgentRequestedEditorSave(
  requestId: string,
  author: PipelineAgentAuthor,
): void {
  requests.set(requestId, {
    author,
    until: Date.now() + AGENT_EDITOR_SAVE_WINDOW_MS,
  });
  const [oldest] = requests.keys();
  if (requests.size > MAX_REMEMBERED_REQUESTS && oldest !== undefined)
    requests.delete(oldest);
}

export function agentRequestedEditorSave(
  requestId: string | undefined,
): PipelineAgentAuthor | undefined {
  if (requestId !== undefined) return requests.get(requestId)?.author;
  const now = Date.now();
  const recent = [...requests.values()]
    .filter(({ until }) => now < until)
    .map(({ author }) => author)
    .reverse();
  return recent.find(({ turnOrigin }) => turnOrigin !== 'local') ?? recent[0];
}

export function endAgentRequestedEditorSave(requestId: string): void {
  requests.delete(requestId);
}
