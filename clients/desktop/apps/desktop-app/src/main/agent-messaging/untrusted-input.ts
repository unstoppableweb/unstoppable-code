const FORBIDDEN_CHAT_INPUT_FIELDS = [
  'userMessageSource',
  'autoResume',
  'resumesInterruptedTurn',
  'resumesUserMessageId',
  'interruptedTurns',
  'agentSent',
  // Main-owned (CAN-8335): only main marks another computer's input, and
  // names it only from this computer's own pairing record (CAN-7947).
  'remoteInput',
  'legacyCodexEffort',
  'remoteSenderLabel',
  // Main marks a tracked plan's Execute when it admits it (CAN-8826).
  'queuedPlanImplementation',
  'agentSenderProvenance',
  'agentSendSetup',
  'agentSteeringActor',
  'delegationNoticeBatchId',
  // Host-issued managed delegation delivery identity: only the delegation
  // service creates these rows.
  'managedDelegationDeliveryId',
  'internalRow',
  'consolidatedWatcherUserMessageIds',
  'watcherPartSnapshots',
  'turnOverride',
  'automationDispatch',
  // Main-only: voice mode's quick turns (lookup handoffs).
  'quickTurn',
  // Main-only (CAN-7735): only main's own retry classifies itself.
  'systemInitiation',
  'nativeAutomationRunInputId',
  'nativeAutomationScheduleId',
  // Main-only: who started the turn, for completion notifications.
  'turnSource',
  // Main-only (CAN-10162): an automation run's Bot mode origins.
  'botModeOrigins',
  'executionHarnessChoice',
  // Main-owned provider-switch state (CAN-6445): a caller must not pick which
  // parked session resumes or force a seed.
  'providerSessions',
  'providerSwitchSeedPending',
] as const;

/** hiddenContext kinds only main creates; untrusted ingress refuses them. */
const MAIN_ONLY_HIDDEN_CONTEXT_KINDS: ReadonlySet<unknown> = new Set([
  'agent-sender-context',
  // CAN-10119: main resolves an attached live share message itself.
  'live-share-quote',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inspectAuthoritativeFields(value: Record<string, unknown>): void {
  FORBIDDEN_CHAT_INPUT_FIELDS.forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(value, field)) {
      throw new Error(
        `Untrusted chat input cannot contain the "${field}" field.`,
      );
    }
  });

  const hiddenContext = value.hiddenContext;
  if (
    isRecord(hiddenContext) &&
    MAIN_ONLY_HIDDEN_CONTEXT_KINDS.has(hiddenContext.kind)
  ) {
    throw new Error(
      `Untrusted chat input cannot contain hiddenContext kind "${String(hiddenContext.kind)}".`,
    );
  }
}

/**
 * Reject main-authored attribution and delivery identity only at authoritative
 * chat input locations.
 * This deliberately does not recursively inspect arbitrary JSON (for example,
 * tool-result blocks, attachment metadata, or body data), where these property
 * names may be ordinary user content.
 *
 * Known request locations include direct send/request fields, chat command
 * seeds and fork destinations, direct persisted-message fields, and the
 * request payloads in a persisted input-delivery ledger. Ordinary comment and
 * watcher hidden contexts remain valid.
 */
export function assertUntrustedChatInput(value: unknown): void {
  if (!isRecord(value)) return;

  const seenTabs = new WeakSet<object>();
  const seenCommands = new WeakSet<object>();
  const seenRequests = new WeakSet<object>();
  const seenLedgers = new WeakSet<object>();

  const inspectRequest = (request: unknown): void => {
    if (!isRecord(request) || seenRequests.has(request)) {
      return;
    }
    seenRequests.add(request);
    inspectAuthoritativeFields(request);
    if (typeof request.id === 'string' && Array.isArray(request.messages)) {
      inspectTab(request);
    }
    inspectTab(request.seedTab);
    inspectTab(request.tabSnapshot);
    inspectTab(request.destinationTab);
    inspectCommand(request.replacementTab);
    inspectLedger(request.inputDelivery);
  };

  const inspectMessage = (message: unknown): void => {
    if (isRecord(message)) inspectAuthoritativeFields(message);
  };

  const inspectMessages = (messages: unknown): void => {
    if (!Array.isArray(messages)) return;
    for (const message of messages) inspectMessage(message);
  };

  const inspectLedger = (ledger: unknown): void => {
    if (!isRecord(ledger) || seenLedgers.has(ledger)) return;
    seenLedgers.add(ledger);
    if (!Array.isArray(ledger.rows)) return;

    for (const row of ledger.rows) {
      if (!isRecord(row)) continue;
      inspectRequest(row.payload);
      if (!Array.isArray(row.attempts)) continue;
      for (const attempt of row.attempts) {
        if (isRecord(attempt)) inspectRequest(attempt.payloadSnapshot);
      }
    }
  };

  const inspectTab = (tab: unknown): void => {
    if (!isRecord(tab) || seenTabs.has(tab)) return;
    seenTabs.add(tab);
    inspectAuthoritativeFields(tab);
    inspectMessages(tab.messages);
    inspectLedger(tab.inputDelivery);
  };

  const inspectCommand = (command: unknown): void => {
    if (!isRecord(command) || seenCommands.has(command)) return;
    seenCommands.add(command);
    inspectAuthoritativeFields(command);

    inspectTab(command.seedTab);
    inspectTab(command.destinationTab);
    inspectCommand(command.replacementTab);
  };

  inspectAuthoritativeFields(value);

  // A standalone persisted tab is a supported caller shape (including the
  // parent-owned persistedChatTabFromCreateCommand boundary).
  if (typeof value.id === 'string' && Array.isArray(value.messages)) {
    inspectTab(value);
  }

  // Public request/envelope wrappers are traversed only through their known
  // request-bearing fields. Never descend into arbitrary nested payload data.
  inspectRequest(value.payload);
  inspectCommand(value.command);
  inspectTab(value.seedTab);
  inspectTab(value.tabSnapshot);
  inspectTab(value.destinationTab);
  inspectCommand(value.replacementTab);
  inspectLedger(value.inputDelivery);
}
