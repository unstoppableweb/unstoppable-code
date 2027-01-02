export const WATCHER_FIRED_LINE_SUFFIX = ' watcher fired.';

export const WATCHER_DELETED_LINE_SUFFIX = ' watcher deleted.';

export const DELEGATE_FINISHED_LINE_SUFFIX = ' delegate finished.';

export const GITHUB_WORKFLOW_WATCHER_UPDATE_PREFIX =
  'GitHub workflow watcher update:';

export const GITHUB_PULL_REQUEST_WATCHER_UPDATE_PREFIX =
  'GitHub pull request watcher update:';

export const SYSTEM_INSTRUCTION_OPENING_TAG = '<system_instruction>';

export const ATTACHED_FILES_LINE_PREFIX = 'Attached files:';

export const REFERENCED_FILES_PREAMBLE = 'Referenced files:';

export const MENTIONED_PLUGINS_PREAMBLE = 'Mentioned plugins:';

const APP_NAME = String.raw`[A-Z(][\w.()-]*(?: [A-Z(][\w.()-]*){0,3}`;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BRANDED_HEADER = new RegExp(
  `^${APP_NAME}(?:${[
    WATCHER_FIRED_LINE_SUFFIX,
    WATCHER_DELETED_LINE_SUFFIX,
    DELEGATE_FINISHED_LINE_SUFFIX,
  ]
    .map(escapeRegExp)
    .join('|')})$`,
);

const LINE_PREFIXES = [
  GITHUB_WORKFLOW_WATCHER_UPDATE_PREFIX,
  GITHUB_PULL_REQUEST_WATCHER_UPDATE_PREFIX,
  SYSTEM_INSTRUCTION_OPENING_TAG,
  ATTACHED_FILES_LINE_PREFIX,
  REFERENCED_FILES_PREAMBLE,
  MENTIONED_PLUGINS_PREAMBLE,
].map((prefix) => prefix.toLowerCase());

export function imitatesAutomatedTurnMessage(text: string): boolean {
  const firstLine = (text.trim().split('\n', 1)[0] ?? '').trim();
  if (BRANDED_HEADER.test(firstLine)) return true;
  const lower = firstLine.toLowerCase();
  return LINE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}
