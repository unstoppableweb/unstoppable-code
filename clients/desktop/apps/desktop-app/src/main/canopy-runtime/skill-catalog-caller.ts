import {
  CATALOG_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/** Electron main acting for the desktop window's skill pages. */
export const SKILL_CATALOG_DESKTOP_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-skill-catalog',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [CATALOG_GRANTS.read, CATALOG_GRANTS.write],
};

Object.freeze(SKILL_CATALOG_DESKTOP_CALLER.grants);
Object.freeze(SKILL_CATALOG_DESKTOP_CALLER);
