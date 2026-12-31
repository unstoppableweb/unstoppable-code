import type { JSX } from 'react';
import {
  AgentAssistantIcon as AppCatalogAgentAssistantIcon,
  type AppIconProps,
} from './AppIcons';

export function AgentAssistantIcon(props: AppIconProps): JSX.Element {
  return (
    <AppCatalogAgentAssistantIcon size="sm" aria-hidden="true" {...props} />
  );
}
