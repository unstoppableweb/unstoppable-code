import type { AgentActionErrorCode } from '@canopy/protocol/agent-action-errors';

export class DiscoveryError extends Error {
  constructor(
    public readonly code: AgentActionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DiscoveryError';
  }
}

/**
 * CAN-10128: thrown in place of main reading a daemon-served chat's stored
 * settings, which the core snapshot does not project. Fixed text.
 */
export class TaskChatSettingsUnservedError extends DiscoveryError {
  public constructor() {
    super(
      'missing_capability',
      "This chat's settings are not served by the background service yet.",
    );
  }
}
