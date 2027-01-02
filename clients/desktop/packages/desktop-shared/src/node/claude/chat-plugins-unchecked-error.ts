import { WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED } from '@canopy/protocol/canopy-core';

const REASONS_SHOWN = 5;
const REASON_SHOWN_MAX = 400;

export class ChatPluginsUncheckedError extends Error {
  constructor(
    readonly reasons: readonly string[] = [
      WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED,
    ],
    what = "This message wasn't sent, because this chat's skills and plugins can't all be used.",
  ) {
    const more = reasons.length - REASONS_SHOWN;
    super(
      [
        what,
        ...reasons
          .slice(0, REASONS_SHOWN)
          .map((reason) => reason.slice(0, REASON_SHOWN_MAX)),
        ...(more > 0 ? [`And ${String(more)} more.`] : []),
      ].join(' '),
    );
    this.name = 'ChatPluginsUncheckedError';
  }
}
