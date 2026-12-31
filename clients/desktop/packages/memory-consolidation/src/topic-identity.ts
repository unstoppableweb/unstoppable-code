import { normalizeMemoryText } from './text';

const TOPICS_PREFIX = 'topics/';
const MARKDOWN_EXTENSION = '.md';

export function topicIdentity(filename: string): string {
  return filename.toLowerCase();
}

export function memoryFileIdentity(fileKey: string): string {
  if (
    fileKey.length > TOPICS_PREFIX.length &&
    fileKey.slice(0, TOPICS_PREFIX.length).toLowerCase() === TOPICS_PREFIX
  ) {
    return `${TOPICS_PREFIX}${topicIdentity(fileKey.slice(TOPICS_PREFIX.length))}`;
  }
  return fileKey;
}

export function topicFileKeyIdentity(filename: string): string {
  return `${TOPICS_PREFIX}${topicIdentity(filename)}`;
}

export interface ScopeTopicInventory {
  readonly names: readonly string[];
  readonly identities: ReadonlySet<string>;
}

export function normalizeTopicName(topic: string): string | undefined {
  const normalized = normalizeMemoryText(topic);
  if (normalized.includes('/') || normalized.includes('\\')) return undefined;
  const name = normalized.replace(/\.md$/i, '');
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
  ) {
    return undefined;
  }
  return name;
}

export function isListedTopicName(filename: string): boolean {
  if (!filename.endsWith(MARKDOWN_EXTENSION)) return false;
  const stem = filename.slice(0, -MARKDOWN_EXTENSION.length);
  return normalizeTopicName(stem) === stem;
}

export function scopeTopicInventory(
  filenames: Iterable<string>,
): ScopeTopicInventory {
  const all = [...filenames];
  return {
    names: all.filter(isListedTopicName),
    identities: new Set(all.map(topicIdentity)),
  };
}
