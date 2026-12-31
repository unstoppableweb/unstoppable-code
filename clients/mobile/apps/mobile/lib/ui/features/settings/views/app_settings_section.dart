import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/settings-list/canopy_settings_menu_row.dart';
import 'package:mobile/core/design-system/settings-list/canopy_settings_row.dart';
import 'package:mobile/core/design-system/settings-list/canopy_settings_section.dart';
import 'package:mobile/core/design-system/settings-list/canopy_settings_switch_row.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/navigation/home_decisions_destination.dart';
import 'package:mobile/ui/core/theme_controller.dart';
import 'package:mobile/ui/core/usage_data_controller.dart';
import 'package:mobile/ui/features/settings/view_models/account_toggle_view_model.dart';
import 'package:mobile/ui/features/settings/view_models/notifications_view_model.dart';
import 'package:mobile/ui/features/settings/views/widgets/server_environment_row.dart';
import 'package:provider/provider.dart';

class AppSettingsSection extends StatelessWidget {
  const AppSettingsSection({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = context.watch<ThemeController>();
    final usageData = context.watch<UsageDataController>();
    return CanopySettingsSection(
      heading: 'App',
      children: [
        CanopySettingsMenuRow<ThemeMode>(
          glyph: CanopyGlyph.brightness,
          title: 'Appearance',
          value: theme.mode,
          options: const [
            (ThemeMode.system, 'System'),
            (ThemeMode.light, 'Light'),
            (ThemeMode.dark, 'Dark'),
          ],
          onSelected: (mode) => unawaited(theme.setMode(mode)),
        ),
        _AccountToggleRow(
          toggle: context.watch<NotificationsViewModel>(),
          glyph: CanopyGlyph.bell,
          title: 'Push notifications',
        ),
        if (HomeDecisionsDestination.maybeOf(context)?.available ?? false)
          const _DecisionAlertsRow(),
        CanopySettingsSwitchRow(
          glyph: CanopyGlyph.bug,
          title: 'Crash reports',
          value: usageData.crashReportsEnabled,
          onChanged: (value) =>
              unawaited(usageData.setCrashReportsEnabled(value)),
        ),
        CanopySettingsSwitchRow(
          glyph: CanopyGlyph.electrocardiogram,
          title: 'Usage analytics',
          value: usageData.analyticsEnabled,
          onChanged: (value) => unawaited(usageData.setAnalyticsEnabled(value)),
        ),
        if (AppConfig.usesStagingServer) const ServerEnvironmentRow(),
      ],
    );
  }
}

class _DecisionAlertsRow extends StatelessWidget {
  const _DecisionAlertsRow();

  @override
  Widget build(BuildContext context) => _AccountToggleRow(
    toggle: context.watch<DecisionAlertsViewModel>(),
    glyph: CanopyGlyph.squareChecklist,
    title: 'Decision alerts',
    unavailableReason: context.watch<NotificationsViewModel>().enabled
        ? null
        : 'Turn on push notifications to get decision alerts',
  );
}

class _AccountToggleRow extends StatelessWidget {
  const _AccountToggleRow({
    required this.toggle,
    required this.glyph,
    required this.title,
    this.unavailableReason,
  });

  final AccountToggleViewModel toggle;
  final CanopyGlyph glyph;
  final String title;
  final String? unavailableReason;

  @override
  Widget build(BuildContext context) {
    final vm = toggle;
    final available = unavailableReason == null;
    if (vm.isLoading) {
      return CanopySettingsRow(
        glyph: glyph,
        title: title,
        value: const CanopySettingsValue.loading(),
      );
    }
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        CanopySettingsSwitchRow(
          glyph: glyph,
          title: title,
          subtitle: unavailableReason,
          value: vm.enabled && available,
          onChanged: vm.isMutating || !available
              ? null
              : (value) => unawaited(vm.setEnabled(value)),
        ),
        if (vm.error != null)
          Padding(
            padding: const EdgeInsetsDirectional.only(
              start: AppDimens.navRowTitleInset,
              end: AppDimens.padding8,
              bottom: AppDimens.padding8,
            ),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    'Could not update notification settings.',
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: colors['fg-destructive'],
                    ),
                  ),
                ),
                CanopyButton(
                  label: 'Try again',
                  variant: CanopyButtonVariant.inline,
                  onPressed: () => unawaited(vm.load()),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
