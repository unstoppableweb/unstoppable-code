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

  final String? notificationSpaceId;
}

typedef DeviceChatCatalog = ({
  List<DeviceChatRef> chats,
  List<DeviceChatWorkspace> workspaces,
});

final class DeviceChatWorkspace {
  DeviceChatWorkspace(this.id, this.name);
  final String id, name;
}
