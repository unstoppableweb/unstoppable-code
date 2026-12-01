/**
 * Public twin of `registry.env.ts` (CAN-8099): the public source export
 * renames this file onto the entry. No hosted settings or groups.
 *
 * `satisfies`, not an annotation: an annotation gives each an index
 * signature, which widens the schema's `SettingName` to `string`.
 */
import type { EnvPorts } from '../lib/hosted-ports/env';

export const settingGroups = {} satisfies EnvPorts['settingGroups'];

export const settings = {} satisfies EnvPorts['settings'];
