import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/widgets.dart';
import 'package:mobile/data/models/workspace_context.dart';

const int recentChatsLimit = 30;

const int homeRecentChatsShown = 5;

enum RecentChatAttention { none, unread, awaitingAnswer }

enum RecentChatKind { worktree, cowork, orchestrator }

final class HomeRecentChat {
  const HomeRecentChat({
    required this.key,
    required this.title,
    required this.computerName,
    required this.attention,
    required this.activityAt,
    required this.open,
    required this.isCurrent,
    this.kind,
    this.avatar,
    this.projectColor,
    this.subtitle,
    this.locationLabel,
    this.cachedTranscript,
  });

  final RecentChatKind? kind;

  final BotGlyphView? avatar;

  final Color? projectColor;

  final String? subtitle;

  final String key;

  final bool Function() isCurrent;
  final String title;

  final String computerName;
  final String? locationLabel;
  final RecentChatAttention attention;

  final DateTime? activityAt;

  final Widget? Function()? cachedTranscript;

  final Future<void> Function(
    BuildContext context,
    Future<void> Function(Widget page) showChat,
  )
  open;
}

typedef HomeRecentChatsSnapshot = ({
  List<HomeRecentChat> chats,

  bool loading,

  bool connected,
});

abstract interface class HomeRecentChatsSource implements Listenable {
  HomeRecentChatsSnapshot read(WorkspaceContext context);

  Future<void> refresh();
}
