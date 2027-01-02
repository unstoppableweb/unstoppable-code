import type {
  SettingsPageData,
  SettingsPageDataKind,
  SettingsRoute,
} from '@canopy/protocol/settings';

export type SettingsPageDataFor<K extends SettingsPageDataKind> = Extract<
  SettingsPageData,
  { kind: K }
>;

export interface SettingsPageProps<K extends SettingsPageDataKind> {
  readonly route: SettingsRoute;
  readonly page: SettingsPageDataFor<K>;
}
