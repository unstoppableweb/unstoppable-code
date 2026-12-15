import 'models.dart';

/// Why a recent chat carries the attention dot, if it does.
enum DeviceRecentAttention {
  none,
  unread,

  /// It needs the person: a question to answer or a tool call to approve.
  awaitingAnswer,
}

/// Where a recent chat lives.
enum DeviceRecentKind { worktree, cowork, orchestrator }

/// One chat in a computer's Recents.
final class DeviceRecentChat {
  const DeviceRecentChat({
    required this.ref,
    required this.kind,
    required this.worktreeName,
    required this.activityAt,
    required this.attention,
  });
  final DeviceChatRef ref;
  final DeviceRecentKind kind;

  /// The worktree's name; null for Cowork and Orchestrator chats.
  final String? worktreeName;

  /// Null when the computer does not say when the chat was last active.
  final DateTime? activityAt;
  final DeviceRecentAttention attention;
}

/// Each worktree's latest chat title among [chats], by `projectId/worktreeId`.
/// Chats without a date count as older than dated ones.
Map<String, String> latestWorktreeChatTitles(Iterable<DeviceRecentChat> chats) {
  final latest = <String, DeviceRecentChat>{};
  for (final chat in chats) {
    if (chat.kind != DeviceRecentKind.worktree) continue;
    final key = '${chat.ref.projectId}/${chat.ref.worktreeId}';
    final held = latest[key];
    final at = chat.activityAt;
    if (held == null ||
        (at != null &&
            (held.activityAt == null || at.isAfter(held.activityAt!)))) {
      latest[key] = chat;
    }
  }
  return {
    for (final MapEntry(:key, :value) in latest.entries) key: value.ref.title,
  };
}
