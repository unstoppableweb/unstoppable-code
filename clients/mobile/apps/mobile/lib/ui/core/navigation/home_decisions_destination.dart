import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';

const int homeDecisionCardsShown = 2;

@immutable
final class HomeDecision {
  const HomeDecision({
    required this.id,
    required this.title,
    required this.botName,
    required this.openedAt,
  });

  final String id;
  final String title;
  final String botName;
  final DateTime openedAt;

  @override
  bool operator ==(Object other) =>
      other is HomeDecision &&
      other.id == id &&
      other.title == title &&
      other.botName == botName &&
      other.openedAt == openedAt;

  @override
  int get hashCode => Object.hash(id, title, botName, openedAt);
}

class HomeDecisionsDestination extends InheritedWidget {
  const HomeDecisionsDestination({
    super.key,
    required this.builder,
    required this.available,
    required this.waitingCount,
    required this.waiting,
    required this.open,
    required this.openAll,
    required super.child,
  });

  final Widget Function(BuildContext context, bool active) builder;
  final bool available;
  final int waitingCount;
  final List<HomeDecision> waiting;
  final void Function(BuildContext context, String decisionId) open;
  final VoidCallback openAll;

  static HomeDecisionsDestination? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<HomeDecisionsDestination>();

  @override
  bool updateShouldNotify(HomeDecisionsDestination oldWidget) =>
      builder != oldWidget.builder ||
      available != oldWidget.available ||
      waitingCount != oldWidget.waitingCount ||
      !listEquals(waiting, oldWidget.waiting) ||
      open != oldWidget.open ||
      openAll != oldWidget.openAll;
}
