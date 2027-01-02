export type ProjectReceiptAddress = {
  projectId: string;
  taskId: string;
  chatId: string;
};

export type BotReceiptAddress = {
  botId: string;
  taskId: string;
  chatId: string;
};

export type WatcherReceipt = {
  watcherId: string;
  disposition: 'created' | 'deduplicated';
};

export type AcceptedInputReceipt = {
  address: ProjectReceiptAddress | BotReceiptAddress;
  acceptedAt: string;
  turnId?: string;
  watcherReceipts: WatcherReceipt[];
} & (
  | { disposition: 'started'; messageId: string; queuedMessageId?: string }
  | { disposition: 'queued'; queuedMessageId: string; messageId?: string }
);

export type HeldInputReceipt = {
  address: ProjectReceiptAddress;
  disposition: 'held';
  held: { reason: 'bot_work_limit'; message: string };
};

export type SteeredInputReceipt = {
  address: ProjectReceiptAddress;
  queuedMessageId: string;
  disposition: 'steered';
  steeredAt: string;
};

export type CreatedTaskChatReceipt = {
  address: ProjectReceiptAddress | BotReceiptAddress;
  taskCreated: boolean;
  chatCreated: boolean;
  model?: string;
  agentId?: string;
  input?: AcceptedInputReceipt;
  held?: { reason: 'bot_work_limit'; message: string };
  monitoring?: TaskMonitoringReceipt;
};

export type TaskMonitoringReceipt =
  | { state: 'started' }
  | { state: 'not_started'; message: string };
