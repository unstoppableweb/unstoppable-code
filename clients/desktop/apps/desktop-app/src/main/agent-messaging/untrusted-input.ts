const FORBIDDEN_CHAT_INPUT_FIELDS = [
  'userMessageSource',
  'autoResume',
  'resumesInterruptedTurn',
  'resumesUserMessageId',
  'interruptedTurns',
  'agentSent',
  'remoteInput',
  'legacyCodexEffort',
  'remoteSenderLabel',
  'queuedPlanImplementation',
  'agentSenderProvenance',
  'agentSendSetup',
  'agentSteeringActor',
  'delegationNoticeBatchId',
  'managedDelegationDeliveryId',
  'internalRow',
  'consolidatedWatcherUserMessageIds',
  'watcherPartSnapshots',
  'turnOverride',
  'automationDispatch',
  'quickTurn',
  'systemInitiation',
  'nativeAutomationRunInputId',
  'nativeAutomationScheduleId',
  'turnSource',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'scopedCaller',
  'voiceHandoff',
  'continuesAutomated',
  'executionHarnessChoice',
  'providerSessions',
  'providerSwitchSeedPending',
] as const;

const FORBIDDEN_MESSAGE_FIELDS = [
  ...FORBIDDEN_CHAT_INPUT_FIELDS,
  'writtenByPerson',
] as const;

const MAIN_ONLY_HIDDEN_CONTEXT_KINDS: ReadonlySet<unknown> = new Set([
  'agent-sender-context',
  'live-share-quote',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inspectAuthoritativeFields(
  value: Record<string, unknown>,
  forbidden: readonly string[] = FORBIDDEN_CHAT_INPUT_FIELDS,
): void {
  forbidden.forEach((field) => {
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
    if (!isRecord(message)) return;
    inspectAuthoritativeFields(message, FORBIDDEN_MESSAGE_FIELDS);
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

  if (typeof value.id === 'string' && Array.isArray(value.messages)) {
    inspectTab(value);
  }

  inspectRequest(value.payload);
  inspectCommand(value.command);
  inspectTab(value.seedTab);
  inspectTab(value.tabSnapshot);
  inspectTab(value.destinationTab);
  inspectCommand(value.replacementTab);
  inspectLedger(value.inputDelivery);
}
