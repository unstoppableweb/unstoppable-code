// The receipts the project and bot writes answer, shared by every host that
// serves them (desktop and the web host for cloud projects).

/** A chat in a project, by canonical IDs. */
export type ProjectReceiptAddress = {
  projectId: string;
  taskId: string;
  chatId: string;
};

/** A chat of a bot, by canonical IDs. */
export type BotReceiptAddress = {
  botId: string;
  taskId: string;
  chatId: string;
};

export type WatcherReceipt = {
  watcherId: string;
  disposition: 'created' | 'deduplicated';
};

/**
 * Proof that the target accepted one input (plan 8.1). A queued receipt
 * carries the actual host queue row ID; a started one the canonical input ID.
 * Turn IDs are never synthesized.
 */
export type AcceptedInputReceipt = {
  address: ProjectReceiptAddress | BotReceiptAddress;
  acceptedAt: string;
  turnId?: string;
  watcherReceipts: WatcherReceipt[];
} & (
  | { disposition: 'started'; messageId: string; queuedMessageId?: string }
  | { disposition: 'queued'; queuedMessageId: string; messageId?: string }
);

/**
 * CAN-10290: a Bot's first message into its own task while that task waits
 * for a free slot. Nothing was sent: it starts by itself when one of the
 * Bot's tasks finishes. Desktop only; the web host never returns it.
 */
export type HeldInputReceipt = {
  address: ProjectReceiptAddress;
  disposition: 'held';
  held: { reason: 'bot_work_limit'; message: string };
};

/** Steering keeps the original input ID; it never sends another message. */
export type SteeredInputReceipt = {
  address: ProjectReceiptAddress;
  queuedMessageId: string;
  disposition: 'steered';
  steeredAt: string;
};

/**
 * A created (or, for chat creation in an existing task, reused empty) chat.
 * `chatCreated` is false only for documented empty-tab reuse. `input` is
 * present exactly when an initial message was accepted; `held` when it was
 * held at the Bot's work limit instead (CAN-10290).
 */
export type CreatedTaskChatReceipt = {
  address: ProjectReceiptAddress | BotReceiptAddress;
  taskCreated: boolean;
  chatCreated: boolean;
  /**
   * Present exactly when the action supplied `model`: the id stored on the
   * new chat, a route for an Agent on the default model.
   */
  model?: string;
  /** The selected Agent's id, when the selected model is an Agent. */
  agentId?: string;
  input?: AcceptedInputReceipt;
  /**
   * CAN-10290: present when the creating Bot was at its work limit. The
   * task and chat exist; the initial message waits and starts by itself
   * when one of the Bot's tasks finishes. `input` is then absent.
   */
  held?: { reason: 'bot_work_limit'; message: string };
  /**
   * BOTS-21: present when a Bot created the task. `started` means the Bot now
   * receives the task's updates in its Primary chat; otherwise `message`
   * says why it does not. The task exists either way.
   */
  monitoring?: TaskMonitoringReceipt;
};

/** Whether a Bot that created a task monitors it (BOTS-21). */
export type TaskMonitoringReceipt =
  | { state: 'started' }
  | { state: 'not_started'; message: string };
