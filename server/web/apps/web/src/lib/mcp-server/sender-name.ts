import { EXTERNAL_AGENT_LABEL_MAX_LENGTH } from '@canopy/protocol/external-agents';

const MAX_SENDER_NAME_LENGTH = 120;

function bounded(value: string, max: number): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '').trim();
  let result = '';
  for (const character of cleaned) {
    if (result.length + character.length > max) break;
    result += character;
  }
  return result.trim();
}

export function safeClientName(value: string): string {
  return bounded(value, MAX_SENDER_NAME_LENGTH) || 'External agent';
}

export function boundedExternalAgentName(connection: {
  readonly clientName: string;
  readonly label: string | null;
}): string {
  const clientName = safeClientName(connection.clientName);
  if (connection.label === null) return clientName;
  const room = Math.min(
    EXTERNAL_AGENT_LABEL_MAX_LENGTH,
    MAX_SENDER_NAME_LENGTH - clientName.length - ' ()'.length,
  );
  const label = room < 1 ? '' : bounded(connection.label, room);
  return label === '' ? clientName : `${label} (${clientName})`;
}
