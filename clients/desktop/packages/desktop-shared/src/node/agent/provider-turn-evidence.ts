export interface CodexTurnTerminalEvidence {
  turnUserMessageId?: string;
  outcome: 'completed' | 'failed' | 'interrupted';
  endedAtMs: number;
}

export interface CodexTurnEvidence {
  holdsTurn: boolean;
  terminal?: CodexTurnTerminalEvidence;
}

interface SessionTurnEvidence extends CodexTurnEvidence {
  activeTurnUserMessageId?: string;
  terminalObserved?: boolean;
}

const evidenceBySessionKey = new Map<string, SessionTurnEvidence>();

export function beginCodexSessionTurn(
  key: string,
  turnUserMessageId?: string,
): void {
  evidenceBySessionKey.set(key, {
    holdsTurn: true,
    ...(turnUserMessageId !== undefined
      ? { activeTurnUserMessageId: turnUserMessageId }
      : {}),
  });
}

export function finishCodexSessionTurn(
  key: string,
  turnUserMessageId?: string,
): void {
  const evidence = evidenceBySessionKey.get(key);
  if (!evidence?.holdsTurn) return;
  if (
    turnUserMessageId !== undefined &&
    evidence.activeTurnUserMessageId !== turnUserMessageId
  ) {
    return;
  }

  evidence.holdsTurn = false;
  if (!evidence.terminal && !evidence.terminalObserved) {
    evidenceBySessionKey.delete(key);
  }
}

export function recordCodexTurnEnd(
  key: string,
  terminal: CodexTurnTerminalEvidence,
): void {
  const evidence = evidenceBySessionKey.get(key) ?? { holdsTurn: false };
  if (evidence.terminalObserved) return;
  if (
    evidence.holdsTurn &&
    evidence.activeTurnUserMessageId !== undefined &&
    terminal.turnUserMessageId !== undefined &&
    evidence.activeTurnUserMessageId !== terminal.turnUserMessageId
  ) {
    return;
  }

  if (evidence.terminal) {
    return;
  }

  evidence.terminal = { ...terminal };
  evidenceBySessionKey.set(key, evidence);
}

export function getCodexTurnEvidence(key: string): CodexTurnEvidence {
  const evidence = evidenceBySessionKey.get(key);
  if (!evidence) return { holdsTurn: false };
  return {
    holdsTurn: evidence.holdsTurn,
    ...(evidence.terminal ? { terminal: { ...evidence.terminal } } : {}),
  };
}

export function observeCodexTurnTerminal(
  key: string,
  turnUserMessageId?: string,
): void {
  const evidence = evidenceBySessionKey.get(key);
  if (
    !evidence?.terminal ||
    evidence.terminal.turnUserMessageId !== turnUserMessageId
  ) {
    return;
  }

  delete evidence.terminal;
  evidence.terminalObserved = true;
}
