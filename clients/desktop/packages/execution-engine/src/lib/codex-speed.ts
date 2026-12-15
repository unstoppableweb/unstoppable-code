import {
  codexSpeedFastMode,
  type CodexSpeed,
} from '@canopy/protocol/codex-speed';

export * from '@canopy/protocol/codex-speed';

/** Raised when a session or route cannot honor the exact requested speed. */
export class CodexSpeedUnsupportedError extends Error {
  readonly speed: CodexSpeed;

  constructor(speed: CodexSpeed, message: string) {
    super(message);
    this.name = 'CodexSpeedUnsupportedError';
    this.speed = speed;
  }
}

/** Structural subset of `AgentSession` speed setters. */
export interface CodexSpeedSessionSetters {
  setSpeed?(speed: CodexSpeed): Promise<void>;
  setFastMode?(enabled: boolean): Promise<void>;
  setCodexFastMode?(enabled: boolean): Promise<void>;
}

/**
 * Apply the exact requested speed to a live session before the next turn.
 * Prefers `setSpeed`. The legacy boolean setters are a fallback for Regular
 * and Fast only; Ultra fast is rejected (never downgraded) when the session
 * cannot receive an exact speed. A session with no speed setter at all is a
 * no-op for Regular/Fast, matching the prior optional-setter behavior.
 */
export async function applyAgentSessionCodexSpeed(
  session: CodexSpeedSessionSetters,
  speed: CodexSpeed,
): Promise<void> {
  if (session.setSpeed) {
    await session.setSpeed(speed);
    return;
  }
  if (speed === 'ultrafast') {
    throw new CodexSpeedUnsupportedError(
      speed,
      'This session cannot run Ultra fast. Choose Regular or Fast.',
    );
  }
  if (session.setFastMode) {
    await session.setFastMode(codexSpeedFastMode(speed));
    return;
  }
  if (session.setCodexFastMode) {
    await session.setCodexFastMode(codexSpeedFastMode(speed));
  }
}
