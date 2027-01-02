import {
  CANOPY_ACCOUNT_REFRESH_REPLACED_FIELDS,
  canopyAccountRefreshFields,
  parseCanopyAccountSnapshot,
} from '@canopy/protocol/canopy-server/account-snapshot';
import type { CloudAccountSnapshotBuilder } from './refresh';
import {
  cloudAccountIdOf,
  cloudModelPolicySnapshotUnavailable,
} from './record';

export const buildCloudAccountSnapshot: CloudAccountSnapshotBuilder = ({
  current,
  capabilities,
  capabilitiesConfirmed,
  payload,
  updatedAt,
}) => {
  const account: unknown =
    typeof payload === 'object' && payload !== null
      ? Reflect.get(payload, 'account')
      : undefined;
  if (!cloudAccountIdOf(account)) return null;
  const snapshot = parseCanopyAccountSnapshot(payload, capabilities);
  const base: Record<string, unknown> = { ...current.entry };
  for (const field of CANOPY_ACCOUNT_REFRESH_REPLACED_FIELDS)
    delete base[field];
  const modelPolicyEnforcementUnavailable = cloudModelPolicySnapshotUnavailable(
    Reflect.get(Object(payload), 'enforcedSettings'),
  );
  const entry: Record<string, unknown> = {
    ...base,
    ...canopyAccountRefreshFields(snapshot),
    organizationsVerified: snapshot.organizationsRefreshed,
    modelPolicyVerified: !modelPolicyEnforcementUnavailable,
    modelPolicyEnforcementUnavailable,
    account,
    updatedAt,
  };
  if (capabilitiesConfirmed === false) {
    if (Array.isArray(current.entry['capabilities'])) {
      entry['capabilities'] = current.entry['capabilities'];
    } else {
      delete entry['capabilities'];
    }
  }
  return {
    entry,
    organizationsRefreshed: snapshot.organizationsRefreshed,
    billingStatesRefreshed: snapshot.orgBillingStates !== undefined,
  };
};
