/**
 * Environment ports (CAN-8099): the setting groups and settings the schema
 * (`lib/config/env-schema.ts`) takes from the hosted env entry
 * (`src/hosted/registry.env.ts`) or its public twin. Types only; the schema
 * loads outside Next, so everything on this side of the entry uses relative
 * specifiers.
 */
import type { SettingDefinition } from '../config/setting-kit';

export type EnvPorts = {
  /** Spread into `SETTING_GROUPS`: group key to its reference heading. */
  settingGroups: Record<string, string>;
  /** Spread into `ENV_SETTINGS`, in order. */
  settings: Record<string, SettingDefinition<string>>;
};
