import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/widgets.dart';

/// App composition supplies the account's Orchestrator connection.
class HomeOrchestratorDestination extends InheritedWidget {
  const HomeOrchestratorDestination({
    super.key,
    required this.builder,
    required this.name,
    this.glyph,
    required super.child,
  });
  final Widget Function(BuildContext, bool isActive) builder;

  /// The selected computer's name for its Orchestrator (CAN-10102), which
  /// the menu shows for the destination.
  final String name;

  /// The avatar picked for it there (CAN-10020), which the menu draws in
  /// place of its mark; null for the mark.
  final BotGlyphView? glyph;
  static HomeOrchestratorDestination? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<HomeOrchestratorDestination>();
  @override
  bool updateShouldNotify(HomeOrchestratorDestination oldWidget) =>
      builder != oldWidget.builder ||
      name != oldWidget.name ||
      glyph != oldWidget.glyph;
}
