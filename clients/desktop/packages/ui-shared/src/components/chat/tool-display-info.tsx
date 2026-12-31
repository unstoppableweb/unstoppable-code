import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { ComponentType, SVGProps } from 'react';
import {
  AgentIcon,
  AppAdvisorIcon,
  AppAdvisorWatcherIcon,
  ClaudeLogo,
  CommandIcon,
  DocumentIcon,
  DocumentSearchIcon,
  GlobeIcon,
  GraphIcon,
  MagnifyingGlassIcon,
  MonitorIcon,
  PipelineIcon,
  PlanModeIcon,
  QuestionMarkIcon,
  SkillIcon,
  TaskIcon,
  TerminalBorderedIcon,
  TerminalIcon,
  WrenchIcon,
} from '../../icons';
import { DocumentPencilIcon, PickIcon } from '../../icons/AppIcons';

export type RemoteControlChatToolFamily =
  | 'read'
  | 'edit'
  | 'write'
  | 'plan'
  | 'bash'
  | 'grep'
  | 'glob'
  | 'todo'
  | 'web'
  | 'agent'
  | 'ask-user'
  | 'script-output'
  | 'skill'
  | 'monitor'
  | 'claude'
  | 'watcher'
  | 'canopy'
  | 'graph'
  | 'app-advisor'
  | 'pipeline-editor'
  | 'computer-use'
  | 'unknown';

type IconComponent = ComponentType<SVGProps<SVGSVGElement>>;

interface ToolFamilyEntry {
  Icon: IconComponent;
  label: string;
}

const TOOL_FAMILY_REGISTRY: Record<
  RemoteControlChatToolFamily,
  ToolFamilyEntry
> = {
  read: { Icon: DocumentIcon, label: 'Read' },
  edit: { Icon: DocumentPencilIcon, label: 'Edit' },
  write: { Icon: DocumentPencilIcon, label: 'Write' },
  plan: { Icon: PlanModeIcon, label: 'Plan' },
  bash: { Icon: TerminalIcon, label: 'Bash' },
  grep: { Icon: DocumentSearchIcon, label: 'Grep' },
  glob: { Icon: MagnifyingGlassIcon, label: 'Glob' },
  todo: { Icon: TaskIcon, label: 'Todo' },
  web: { Icon: GlobeIcon, label: 'Web' },
  agent: { Icon: AgentIcon, label: 'Agent' },
  'ask-user': { Icon: QuestionMarkIcon, label: 'Ask user' },
  'script-output': { Icon: TerminalBorderedIcon, label: 'Script output' },
  skill: { Icon: SkillIcon, label: 'Skill' },
  monitor: { Icon: MonitorIcon, label: 'Monitor' },
  claude: { Icon: ClaudeLogo, label: 'Claude' },
  watcher: { Icon: AppAdvisorWatcherIcon, label: 'Watcher' },
  canopy: { Icon: WrenchIcon, label: 'App' },
  graph: { Icon: GraphIcon, label: 'Code Graph' },
  'app-advisor': { Icon: AppAdvisorIcon, label: ORCHESTRATOR_LABEL },
  'pipeline-editor': { Icon: PipelineIcon, label: 'Workflow editor' },
  'computer-use': { Icon: PickIcon, label: 'Computer use' },
  unknown: { Icon: WrenchIcon, label: 'Tool' },
};

export function getToolFamilyIcon(
  family: RemoteControlChatToolFamily | undefined,
): IconComponent {
  if (!family) return WrenchIcon;
  const entry = TOOL_FAMILY_REGISTRY[family];
  return entry ? entry.Icon : WrenchIcon;
}

export { CommandIcon };
