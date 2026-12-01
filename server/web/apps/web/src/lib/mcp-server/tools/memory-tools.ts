import type { ToolDefinition } from '../types';
import { memorySearch } from './memory/memory-search';
import { memoryFactsList } from './memory/memory-facts-list';
import { memoryFactGet } from './memory/memory-fact-get';
import { memoryFeedbackCreate } from './memory/memory-feedback-create';

// Organization memory search, Memory Explorer reads, and memory feedback.
export const MEMORY_TOOLS: readonly ToolDefinition[] = [
  memorySearch,
  memoryFactsList,
  memoryFactGet,
  memoryFeedbackCreate,
];
