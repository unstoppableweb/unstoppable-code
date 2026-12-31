import 'package:flutter/widgets.dart';

class CanopyComposerPrimarySlot extends InheritedWidget {
  const CanopyComposerPrimarySlot({
    super.key,
    required this.primary,
    required super.child,
  });

  final bool primary;

  static bool of(BuildContext context) =>
      context
          .dependOnInheritedWidgetOfExactType<CanopyComposerPrimarySlot>()
          ?.primary ??
      false;

  @override
  bool updateShouldNotify(CanopyComposerPrimarySlot oldWidget) =>
      primary != oldWidget.primary;
}
