import 'server-only';
import type { MemoryScopeKind } from '@canopy/protocol/canopy-core';
import { refuse } from '@/lib/web-core/operations';

export function cloudMemoryKind(memory: MemoryScopeKind): 'user' | 'workspace' {
  if (memory === 'bot')
    throw refuse('failed_precondition', 'This memory scope is unavailable.', {
      code: 'core.memory.scopeUnavailable',
    });
  return memory;
}
