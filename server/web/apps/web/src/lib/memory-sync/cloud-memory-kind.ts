import 'server-only';
import type { MemoryScopeKind } from '@canopy/protocol/canopy-core';
import { refuse } from '@/lib/web-core/operations';

/**
 * The cloud memory a request names. A Bot's memory stays on the computer the
 * Bot runs on (BOTS-25), so the web core refuses `bot` before any admission,
 * read or write, the same way as another scope it cannot serve.
 */
export function cloudMemoryKind(memory: MemoryScopeKind): 'user' | 'workspace' {
  if (memory === 'bot')
    throw refuse('failed_precondition', 'This memory scope is unavailable.', {
      code: 'core.memory.scopeUnavailable',
    });
  return memory;
}
