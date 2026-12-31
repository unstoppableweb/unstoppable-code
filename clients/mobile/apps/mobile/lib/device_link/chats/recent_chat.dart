import 'models.dart';

enum DeviceRecentAttention { none, unread, awaitingAnswer }

enum DeviceRecentKind { worktree, cowork, orchestrator }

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

  final String? worktreeName;

  final DateTime? activityAt;
  final DeviceRecentAttention attention;
}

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
