import {
  codexSpeedFastMode,
  type CodexSpeed,
} from '@canopy/protocol/codex-speed';

export * from '@canopy/protocol/codex-speed';

export class CodexSpeedUnsupportedError extends Error {
  readonly speed: CodexSpeed;

  constructor(speed: CodexSpeed, message: string) {
    super(message);
    this.name = 'CodexSpeedUnsupportedError';
    this.speed = speed;
  }
}

export interface CodexSpeedSessionSetters {
  setSpeed?(speed: CodexSpeed): Promise<void>;
  setFastMode?(enabled: boolean): Promise<void>;
  setCodexFastMode?(enabled: boolean): Promise<void>;
}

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
