import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/widgets.dart';
import 'package:mobile/data/models/workspace_context.dart';

/// Most rows per computer Recents keeps before older history is cut off;
/// See all lists them, and search reaches older chats. The core's saved copy
/// keeps enough Cowork chats for this many (`KEPT_COWORK_CHATS_PER_PROJECT`
/// in `cc-app/src/saved.rs`); raise both together.
const int recentChatsLimit = 30;

/// How many recent chats Home shows.
const int homeRecentChatsShown = 5;

/// Why a row carries the attention dot, if it does.
enum RecentChatAttention {
  none,
  unread,

  /// It needs the person: a question to answer or a tool call to approve.
  awaitingAnswer,
}

/// Where a recent chat lives, which its row's icon shows.
enum RecentChatKind { worktree, cowork, orchestrator }

/// One row of Recents.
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

  /// Null when the source does not say.
  final RecentChatKind? kind;

  /// An Orchestrator chat's picked avatar (CAN-10020), drawn in place of
  /// its kind's icon; null for the icon.
  final BotGlyphView? avatar;

  /// Its project's color, which Home tints its row with; null for a chat
  /// outside a colored project, such as an Orchestrator chat.
  final Color? projectColor;

  /// Its project or agent, and its worktree's name for a worktree chat.
  final String? subtitle;

  /// Stable identity across computers, safe for widget keys.
  final String key;

  /// Reads the live selection, including conversation switches inside the page.
  final bool Function() isCurrent;
  final String title;

  /// The computer the chat runs on, which the row is announced with.
  final String computerName;
  final String? locationLabel;
  final RecentChatAttention attention;

  /// Sort key; null when the computer does not say when it was last active.
  final DateTime? activityAt;

  /// Supplies a read-only transcript while the live page prepares.
  final Widget? Function()? cachedTranscript;

  /// Opens the chat from [context], which must outlive the drawer. The shell
  /// hosts [showChat]'s page until another destination is selected; completing
  /// this future releases the chat's selection before the next chat opens.
  /// Network cleanup retires in the background with selection ownership checks.
  final Future<void> Function(
    BuildContext context,
    Future<void> Function(Widget page) showChat,
  )
  open;
}

/// Recents for the selected workspace context.
typedef HomeRecentChatsSnapshot = ({
  List<HomeRecentChat> chats,

  /// Whether any connected computer is still reading its first inventory.
  bool loading,

  /// Whether any computer is connected, so an empty list means no chats.
  bool connected,
});

/// App composition supplies the drawer's Recents, so the shell owns only
/// navigation and never reaches a computer connection itself.
abstract interface class HomeRecentChatsSource implements Listenable {
  HomeRecentChatsSnapshot read(WorkspaceContext context);

  /// Re-reads the drawer's inventory without changing the selected chat.
  Future<void> refresh();
}
