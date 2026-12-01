import type { ToolDefinition } from '../../types';
import { hostList } from './host-list';
import { hostGet } from './host-get';
import { hostInventoryGet } from './host-inventory-get';
import { projectList } from './project-list';
import { projectGet } from './project-get';
import { projectCreate } from './project-create';
import { projectUpdate } from './project-update';
import { modelList } from './model-list';
import { repositoryList } from './repository-list';
import { usageLimitsGet } from './usage-limits-get';

export const HOST_DISCOVERY_TOOLS: readonly ToolDefinition[] = [
  hostList,
  hostGet,
  hostInventoryGet,
  projectList,
  projectGet,
  projectCreate,
  projectUpdate,
  modelList,
  usageLimitsGet,
  repositoryList,
];
