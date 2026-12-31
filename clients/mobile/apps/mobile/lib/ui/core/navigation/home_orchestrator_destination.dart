import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';

class HomeOrchestratorDestination extends InheritedWidget {
  const HomeOrchestratorDestination({
    super.key,
    required this.builder,
    required this.name,
    this.glyph,
    this.bots = const [],
    required super.child,
  });
  final Widget Function(BuildContext, bool isActive) builder;

  final String name;

  final BotGlyphView? glyph;

  final List<HomeBotDestination> bots;
  static HomeOrchestratorDestination? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<HomeOrchestratorDestination>();
  @override
  bool updateShouldNotify(HomeOrchestratorDestination oldWidget) =>
      builder != oldWidget.builder ||
      name != oldWidget.name ||
      glyph != oldWidget.glyph ||
      !listEquals(bots, oldWidget.bots);
}

@immutable
final class HomeBotDestination {
  const HomeBotDestination({
    required this.name,
    required this.glyph,
    required this.chat,
  });
  final String name;

  final BotGlyphView? glyph;
  final HomeRecentChat chat;

  @override
  bool operator ==(Object other) =>
      other is HomeBotDestination &&
      other.name == name &&
      other.glyph == glyph &&
      other.chat.key == chat.key;

  @override
  int get hashCode => Object.hash(name, glyph, chat.key);
}
