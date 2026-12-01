import type { ToolDefinition } from './types';
import { accountGet } from './tools/account-get';
import { connectionGet } from './tools/connection-get';
import { ACCOUNT_TOOLS } from './tools/account-tools';
import { DIGEST_TOOLS } from './tools/digest-tools';
import { USAGE_BILLING_TOOLS } from './tools/usage-billing-tools';
import {
  ORG_DESTRUCTIVE_TOOLS,
  ORG_READ_TOOLS,
  ORG_WRITE_TOOLS,
} from './tools/org-tools';
import { HOST_TOOLS } from './tools/hosts';
import { LIBRARY_TOOLS } from './tools/library-tools';
import { WORK_TOOLS } from './tools/work-tools';
import { MEMORY_TOOLS } from './tools/memory-tools';

/**
 * Every callable tool the hosted MCP servers serve. A catalog entry stays out
 * until a phase adds its host routes. Nothing outside this list can be listed
 * or called.
 */
export const MCP_TOOL_REGISTRY: readonly ToolDefinition[] = [
  accountGet,
  connectionGet,
  ...ACCOUNT_TOOLS,
  ...DIGEST_TOOLS,
  ...USAGE_BILLING_TOOLS,
  ...ORG_READ_TOOLS,
  ...ORG_WRITE_TOOLS,
  ...ORG_DESTRUCTIVE_TOOLS,
  ...LIBRARY_TOOLS,
  ...WORK_TOOLS,
  ...MEMORY_TOOLS,
  ...HOST_TOOLS,
];
