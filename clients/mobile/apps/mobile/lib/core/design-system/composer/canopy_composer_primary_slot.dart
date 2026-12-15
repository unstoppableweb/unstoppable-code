import 'package:flutter/widgets.dart';

/// Marks a composer button placed in Send's slot, which takes Send's solid
/// look there. The composer places a host-supplied button, such as voice
/// mode's, in that slot when there is nothing to send.
class CanopyComposerPrimarySlot extends InheritedWidget {
  const CanopyComposerPrimarySlot({
    super.key,
    required this.primary,
    required super.child,
  });

  final bool primary;

  /// Whether the button at [context] sits in Send's slot.
  static bool of(BuildContext context) =>
      context
          .dependOnInheritedWidgetOfExactType<CanopyComposerPrimarySlot>()
          ?.primary ??
      false;

  @override
  bool updateShouldNotify(CanopyComposerPrimarySlot oldWidget) =>
      primary != oldWidget.primary;
}
