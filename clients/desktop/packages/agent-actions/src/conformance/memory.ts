import { AgentPortError } from '../port/environment-port';
import type {
  AgentMemoryPort,
  AgentMemorySearchHit,
} from '../port/memory-port';

export function createInMemoryAgentMemoryPort<H>(): AgentMemoryPort<H> & {
  saveCount(): number;
} {
  const notes = new Map<string, string>();
  const byKey = new Map<string, string>();
  const noWorkspace = (): AgentPortError =>
    new AgentPortError(
      'invalid_target',
      'Cloud chats have no workspace memory. Use scope "user".',
    );
  return {
    saveCount: () => notes.size,
    save: (input) => {
      if (input.memory !== 'user') return Promise.reject(noWorkspace());
      const known = byKey.get(input.idempotencyKey);
      const fileKey = known ?? `inbox/note-${String(notes.size + 1)}.md`;
      if (known === undefined) {
        notes.set(fileKey, `${input.text.trim()}\n`);
        byKey.set(input.idempotencyKey, fileKey);
      }
      return Promise.resolve({ memory: 'user', fileKey });
    },
    search: (query) => {
      const needle = query.trim().toLowerCase();
      const hits: AgentMemorySearchHit[] = [...notes]
        .filter(([, content]) => content.toLowerCase().includes(needle))
        .map(([fileKey, content]) => ({
          memory: 'user',
          fileKey,
          heading: null,
          snippet: content.trim(),
        }));
      return Promise.resolve(hits);
    },
    read: (input) => {
      if (input.memory !== 'user') return Promise.reject(noWorkspace());
      const content = notes.get(input.fileKey);
      return content === undefined
        ? Promise.reject(
            new AgentPortError(
              'not_found',
              `Memory file not found: [${input.memory}] ${input.fileKey}.`,
            ),
          )
        : Promise.resolve(content);
    },
  };
}
