import 'package:mobile/data/models/chat_tab_item.dart';
import '../worktree_ref.dart';

final class DeviceChatRef implements ChatTabItem, DeviceWorktreeRef {
  const DeviceChatRef({
    required this.projectId,
    required this.worktreeId,
    required this.id,
    required this.title,
  });
  @override
  final String projectId;
  @override
  final String worktreeId;
  final String id, title;
  @override
  String get chatId => id;
  @override
  String get displayTitle => title;
  String get key => '$projectId/$worktreeId/$id';
  Map<String, dynamic> get scope => {
    'projectId': projectId,
    'worktreeId': worktreeId,
  };
  Map<String, dynamic> get target => {...scope, 'chatId': id};
  bool matchesScope(Map<String, dynamic> value) =>
      value['projectId'] == projectId && value['worktreeId'] == worktreeId;
}

/// A Cowork project's Work Entry, a Chats row as the desktop sidebar lists
/// it: one row per entry, however many chats it holds.
final class DeviceCoworkEntry {
  const DeviceCoworkEntry({
    required this.projectId,
    required this.id,
    required this.title,
    required this.unread,
    required this.working,
    this.notificationSpaceId,
  });
  final String projectId, id, title;
  final bool unread, working;

  /// The entry's server notification space, once the computer registered
  /// one.
  final String? notificationSpaceId;
}

/// The search catalog's live chats and the computer's chat workspaces.
typedef DeviceChatCatalog = ({
  List<DeviceChatRef> chats,
  List<DeviceChatWorkspace> workspaces,
});

final class DeviceChatWorkspace {
  DeviceChatWorkspace(this.id, this.name);
  final String id, name;
}
