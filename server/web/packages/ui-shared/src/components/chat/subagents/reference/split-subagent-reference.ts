import {
  parseSubagentReference,
  type SubagentReference,
} from '@canopy/agent-transcript';

export function splitSubagentReference(text: string): {
  readonly reference: SubagentReference | null;
  readonly body: string;
} {
  const parsed = parseSubagentReference(text);
  return parsed
    ? { reference: parsed.reference, body: parsed.body }
    : { reference: null, body: text };
}
