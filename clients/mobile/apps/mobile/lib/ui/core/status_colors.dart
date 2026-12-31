import 'package:flutter/material.dart';
import 'package:mobile/brand/brand.g.dart';

@immutable
class StatusColors extends ThemeExtension<StatusColors> {
  const StatusColors({
    required this.merged,
    required this.unread,
    required this.active,
    required this.failed,
    required this.success,
    required this.warning,
    required this.special,
    required this.accent,
    required this.destructive,
    required this.neutral,
    required this.quaternary,
  });

  final Color merged;

  final Color unread;

  final Color active;

  final Color failed;

  final Color success;

  final Color warning;

  final Color special;

  final Color accent;

  final Color destructive;

  final Color neutral;

  final Color quaternary;

  static final StatusColors light = StatusColors(
    merged: _primitive(Brand.lightPrimitives, 'purple-600'),
    unread: _primitive(Brand.lightPrimitives, 'blue-600'),
    active: _primitive(Brand.lightPrimitives, 'cyan-600'),
    failed: _primitive(Brand.lightPrimitives, 'red-600'),
    success: _primitive(Brand.lightPrimitives, 'green-600'),
    warning: _primitive(Brand.lightSemanticColors, 'fg-attention'),
    special: _primitive(Brand.lightSemanticColors, 'fg-special'),
    accent: _primitive(Brand.lightSemanticColors, 'fg-accent'),
    destructive: _primitive(Brand.lightSemanticColors, 'fg-destructive'),
    neutral: _primitive(Brand.lightSemanticColors, 'fg-secondary'),
    quaternary: _primitive(Brand.lightSemanticColors, 'fg-quaternary'),
  );

  static final StatusColors dark = StatusColors(
    merged: _primitive(Brand.darkPrimitives, 'purple-300'),
    unread: _primitive(Brand.darkPrimitives, 'blue-300'),
    active: _primitive(Brand.darkPrimitives, 'cyan-300'),
    failed: _primitive(Brand.darkPrimitives, 'red-300'),
    success: _primitive(Brand.darkPrimitives, 'green-300'),
    warning: _primitive(Brand.darkSemanticColors, 'fg-attention'),
    special: _primitive(Brand.darkSemanticColors, 'fg-special'),
    accent: _primitive(Brand.darkSemanticColors, 'fg-accent'),
    destructive: _primitive(Brand.darkSemanticColors, 'fg-destructive'),
    neutral: _primitive(Brand.darkSemanticColors, 'fg-secondary'),
    quaternary: _primitive(Brand.darkSemanticColors, 'fg-quaternary'),
  );

  static StatusColors of(BuildContext context) {
    final theme = Theme.of(context);
    return theme.extension<StatusColors>() ??
        (theme.brightness == Brightness.dark ? dark : light);
  }

  static Color _primitive(Map<String, Color> map, String key) {
    return map[key] ?? const Color(0xFF9E9E9E);
  }

  @override
  StatusColors copyWith({
    Color? merged,
    Color? unread,
    Color? active,
    Color? failed,
    Color? success,
    Color? warning,
    Color? special,
    Color? accent,
    Color? destructive,
    Color? neutral,
    Color? quaternary,
  }) {
    return StatusColors(
      merged: merged ?? this.merged,
      unread: unread ?? this.unread,
      active: active ?? this.active,
      failed: failed ?? this.failed,
      success: success ?? this.success,
      warning: warning ?? this.warning,
      special: special ?? this.special,
      accent: accent ?? this.accent,
      destructive: destructive ?? this.destructive,
      neutral: neutral ?? this.neutral,
      quaternary: quaternary ?? this.quaternary,
    );
  }

  @override
  StatusColors lerp(ThemeExtension<StatusColors>? other, double t) {
    if (other is! StatusColors) return this;
    return StatusColors(
      merged: Color.lerp(merged, other.merged, t) ?? merged,
      unread: Color.lerp(unread, other.unread, t) ?? unread,
      active: Color.lerp(active, other.active, t) ?? active,
      failed: Color.lerp(failed, other.failed, t) ?? failed,
      success: Color.lerp(success, other.success, t) ?? success,
      warning: Color.lerp(warning, other.warning, t) ?? warning,
      special: Color.lerp(special, other.special, t) ?? special,
      accent: Color.lerp(accent, other.accent, t) ?? accent,
      destructive: Color.lerp(destructive, other.destructive, t) ?? destructive,
      neutral: Color.lerp(neutral, other.neutral, t) ?? neutral,
      quaternary: Color.lerp(quaternary, other.quaternary, t) ?? quaternary,
    );
  }
}
