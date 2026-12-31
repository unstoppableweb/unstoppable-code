import 'package:flutter/foundation.dart';

@immutable
class CanopyEffortSelection {
  const CanopyEffortSelection({
    this.preview,
    this.choice = 0,
    this.dragging = false,
  });

  final String? preview;

  final int choice;

  final bool dragging;

  String shown(String hostLevel) => preview ?? hostLevel;

  CanopyEffortSelection start(List<String> levels, double value) =>
      CanopyEffortSelection(
        preview: levels[value.round()],
        choice: choice + 1,
        dragging: true,
      );

  CanopyEffortSelection drag(List<String> levels, double value) => dragging
      ? CanopyEffortSelection(
          preview: levels[value.round()],
          choice: choice,
          dragging: true,
        )
      : this;

  ({CanopyEffortSelection next, String? send})? release(
    List<String> levels,
    double value, {
    required String hostLevel,
  }) {
    if (!dragging) return null;
    final level = levels[value.round()];
    final landed = choice + 1;
    if (level == hostLevel) {
      return (next: CanopyEffortSelection(choice: landed), send: null);
    }
    return (
      next: CanopyEffortSelection(preview: level, choice: landed),
      send: level,
    );
  }

  CanopyEffortSelection settle(int landed, {required bool kept}) =>
      !kept && landed == choice
      ? CanopyEffortSelection(choice: choice, dragging: dragging)
      : this;

  CanopyEffortSelection hostChanged({
    required bool levels,
    required bool level,
  }) {
    if (levels) return CanopyEffortSelection(choice: choice);
    if (level && !dragging) return CanopyEffortSelection(choice: choice);
    return this;
  }
}
