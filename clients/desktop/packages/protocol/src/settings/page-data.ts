import { z } from 'zod';
import { settingsRouteSchema, type SettingsRoute } from './routes';
import {
  accountPageDataKindForRoute,
  accountPageDataSchema,
  type AccountPageData,
  type AccountPageDataKind,
} from './page-data-account';
import {
  organizationPageDataKindForRoute,
  organizationPageDataSchema,
  type OrganizationPageData,
  type OrganizationPageDataKind,
} from './page-data-organization';

export const settingsPageDataInputSchema = z.strictObject({
  route: settingsRouteSchema,
});

export type SettingsPageDataInput = z.infer<typeof settingsPageDataInputSchema>;

export const settingsPageDataSchema = z.union([
  accountPageDataSchema,
  organizationPageDataSchema,
]);

export type SettingsPageData = AccountPageData | OrganizationPageData;

export type SettingsPageDataKind =
  | AccountPageDataKind
  | OrganizationPageDataKind;

export function settingsPageDataKindForRoute(
  route: SettingsRoute,
): SettingsPageDataKind {
  return route.scope === 'account'
    ? (accountPageDataKindForRoute(route) ?? 'account.account')
    : organizationPageDataKindForRoute(route);
}
