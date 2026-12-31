import type { SettingDefinition } from '../config/setting-kit';

export type EnvPorts = {
  settingGroups: Record<string, string>;
  settings: Record<string, SettingDefinition<string>>;
};
