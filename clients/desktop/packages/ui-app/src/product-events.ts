export type ProductEventName =
  | 'Audit trail exported'
  | 'Bot archived'
  | 'Bot created'
  | 'Capability installed'
  | 'Changes committed and pushed'
  | 'Chat message sent'
  | 'Cloud account connected'
  | 'Feed item marked completed'
  | 'Feedback submitted'
  | 'Marketplace added'
  | 'Orchestrator prompt sent'
  | 'Plan approved'
  | 'Project added'
  | 'Projects imported'
  | 'Pull request created'
  | 'Pull request merged'
  | 'Question answered from the Feed'
  | 'Task started from Home'
  | 'Task worktree created'
  | 'Tool request answered'
  | 'Workflow run finished'
  | 'Workflow run started'
  | 'Workflow saved';

export type ProductEventValue = string | number | boolean;

export type ProductEventProperties = Readonly<
  Record<string, ProductEventValue>
>;

export type ProductEventSink = (
  name: ProductEventName,
  properties: ProductEventProperties,
) => void;

let sink: ProductEventSink | null = null;

export function setProductEventSink(next: ProductEventSink): () => void {
  sink = next;
  return () => {
    if (sink === next) sink = null;
  };
}

export function trackProductEvent(
  name: ProductEventName,
  properties: ProductEventProperties = {},
): void {
  sink?.(name, properties);
}
