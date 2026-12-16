import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// Motion tokens for the phone. Motion explains a change (a press, an
/// arrival, a result) and every use stops when the person turns on Reduce
/// Motion; the end state never depends on an animation finishing.
abstract final class AppMotion {
  /// Press feedback.
  static const quick = Duration(milliseconds: 120);

  /// Expanding, collapsing and swapping content.
  static const standard = Duration(milliseconds: 240);

  /// Content arriving: list entrances, a success mark.
  static const emphasized = Duration(milliseconds: 420);

  /// Stagger between entering siblings.
  static const stagger = Duration(milliseconds: 40);

  static const ease = Curves.easeOutCubic;
  static const spring = Curves.easeOutBack;

  /// Whether the person asked for less motion.
  static bool reduced(BuildContext context) =>
      MediaQuery.maybeDisableAnimationsOf(context) ?? false;
}

/// The haptic a control plays. One vocabulary keeps the phone's taps
/// consistent: a selection tick for opening and toggling, an impact for
/// committing actions, and success for a finished setup step.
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
