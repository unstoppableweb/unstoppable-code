import type {
  OrgTranscriptSessionSummary,
  OrgTranscriptTurn,
} from '@canopy/protocol/canopy-core';

/**
 * Markdown and JSONL renderings of a session, shared by the single-session
 * download and the export so the two can't drift. Both render one page of
 * turns at a time, so a large session is never held whole.
 */

export const UNAVAILABLE_TURN_TEXT =
  "This part of the transcript isn't available.";

/** A fence longer than any backtick run in `content`. */
export function codeFence(content: string): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function roleHeading(role: string): string {
  switch (role) {
    case 'user':
      return 'User';
    case 'assistant':
      return 'Assistant';
    case 'system':
      return 'System';
    default:
      return role.length > 0
        ? role.charAt(0).toUpperCase() + role.slice(1)
        : 'Message';
  }
}

export function renderSessionMarkdownHeader(
  session: OrgTranscriptSessionSummary,
): string {
  const member = session.member.name ?? 'Former member';
  const lines = [
    `# ${session.branchName}`,
    '',
    `- Member: ${member}${session.member.formerMember ? ' (former member)' : ''}`,
    `- Project: ${session.project.name}`,
    `- Turns: ${session.turnCount}`,
    ...(session.model === null ? [] : [`- Model: ${session.model}`]),
    ...(session.totalCostUsd === null
      ? []
      : [`- Cost: $${session.totalCostUsd.toFixed(2)}`]),
    `- Started: ${session.firstActivityAt}`,
    `- Last activity: ${session.lastActivityAt}`,
    '',
  ];
  return `${lines.join('\n')}\n`;
}

export function renderTurnsMarkdown(
  turns: readonly OrgTranscriptTurn[],
): string {
  const parts: string[] = [];
  for (const turn of turns) {
    if (turn.unavailable !== undefined) {
      parts.push(`> ${UNAVAILABLE_TURN_TEXT}\n`);
      continue;
    }
    for (const message of turn.messages) {
      if (message.content.trim().length === 0) continue;
      const fence = codeFence(message.content);
      parts.push(
        `## ${roleHeading(message.role)} · ${message.occurredAt}\n\n${fence}text\n${message.content}\n${fence}\n`,
      );
    }
  }
  return parts.length === 0 ? '' : `${parts.join('\n')}\n`;
}

/** JSONL: one normalized message per line, or an `unavailable` record per unreadable turn. */
export function renderTurnsJsonl(turns: readonly OrgTranscriptTurn[]): string {
  const lines: string[] = [];
  for (const turn of turns) {
    if (turn.unavailable !== undefined) {
      lines.push(
        JSON.stringify({ turnId: turn.id, unavailable: turn.unavailable }),
      );
      continue;
    }
    for (const message of turn.messages) {
      lines.push(JSON.stringify({ turnId: turn.id, ...message }));
    }
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
