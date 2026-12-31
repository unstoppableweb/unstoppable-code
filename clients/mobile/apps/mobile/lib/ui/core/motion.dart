import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

abstract final class AppMotion {
  static const quick = Duration(milliseconds: 120);

  static const standard = Duration(milliseconds: 240);

  static const emphasized = Duration(milliseconds: 420);

  static const stagger = Duration(milliseconds: 40);

  static const ease = Curves.easeOutCubic;
  static const spring = Curves.easeOutBack;

  static bool reduced(BuildContext context) =>
      MediaQuery.maybeDisableAnimationsOf(context) ?? false;
}

enum AppHaptic {
  none,
  selection,
  light,
  medium,
  success;

  Future<void> play() => switch (this) {
    AppHaptic.none => Future.value(),
    AppHaptic.selection => HapticFeedback.selectionClick(),
    AppHaptic.light => HapticFeedback.lightImpact(),
    AppHaptic.medium => HapticFeedback.mediumImpact(),
    AppHaptic.success => HapticFeedback.heavyImpact(),
  };
}
