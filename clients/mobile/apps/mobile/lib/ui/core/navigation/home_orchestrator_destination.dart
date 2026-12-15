import 'package:flutter/widgets.dart';

/// App composition supplies the account's Orchestrator connection.
class HomeOrchestratorDestination extends InheritedWidget {
  const HomeOrchestratorDestination({
    super.key,
    required this.builder,
    required this.name,
    required super.child,
  });
  final Widget Function(BuildContext, bool isActive) builder;

  /// The selected computer's name for its Orchestrator (CAN-10102), which
  /// the menu shows for the destination.
  final String name;
  static HomeOrchestratorDestination? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<HomeOrchestratorDestination>();
  @override
  bool updateShouldNotify(HomeOrchestratorDestination oldWidget) =>
      builder != oldWidget.builder || name != oldWidget.name;
}
