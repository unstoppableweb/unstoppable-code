import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

import '../icon/canopy_glyph.dart';
import 'canopy_settings_row.dart';

class CanopySettingsSwitchRow extends StatelessWidget {
  const CanopySettingsSwitchRow({
    super.key,
    required this.title,
    required this.value,
    required this.onChanged,
    this.glyph,
    this.subtitle,
  });

  final String title;
  final bool value;
  final ValueChanged<bool>? onChanged;
  final CanopyGlyph? glyph;
  final String? subtitle;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final onChanged = this.onChanged;
    return CanopySettingsRow(
      title: title,
      glyph: glyph,
      subtitle: subtitle,
      enabled: onChanged != null,
      onTap: () => onChanged?.call(!value),
      announcesButton: false,
      trailing: Switch(
        value: value,
        onChanged: onChanged,
        activeThumbColor: colors.onAccent,
        activeTrackColor: colors.accent,
        inactiveThumbColor: colors.foregroundSecondary,
        inactiveTrackColor: colors.surface,
        trackOutlineColor: WidgetStateProperty.resolveWith(
          (states) => states.contains(WidgetState.selected)
              ? colors.accent
              : colors.border,
        ),
      ),
    );
  }
}
