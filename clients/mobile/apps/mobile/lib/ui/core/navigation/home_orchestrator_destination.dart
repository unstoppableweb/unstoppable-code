import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';

/// App composition supplies the account's Orchestrator connection.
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

  /// The selected computer's name for its Orchestrator (CAN-10102), which
  /// the menu shows for the destination.
  final String name;

  /// The avatar picked for it there (CAN-10020), which the menu draws in
  /// place of its mark; null for the mark.
  final BotGlyphView? glyph;

  /// The selected computer's Bots, which Home shows as its Bot strip: the
  /// Orchestrator, then its custom Bots as the desktop's Bots section lists
  /// them; empty without a custom Bot.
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

/// A custom Bot as the menu lists it: its name and avatar, and its Primary
/// chat, which a tap opens as a Recent row's chat opens.
@immutable
final class HomeBotDestination {
  const HomeBotDestination({
    required this.name,
    required this.glyph,
    required this.chat,
  });
  final String name;

  /// Null for the default Bot mark.
  final BotGlyphView? glyph;
  final HomeRecentChat chat;

  /// [chat]'s callbacks aren't compared: its key names the computer and the
  /// chat they open, so an equal destination opens the same chat.
  @override
  bool operator ==(Object other) =>
      other is HomeBotDestination &&
      other.name == name &&
      other.glyph == glyph &&
      other.chat.key == chat.key;

  @override
  int get hashCode => Object.hash(name, glyph, chat.key);
}
