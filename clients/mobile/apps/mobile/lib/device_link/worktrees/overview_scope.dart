import 'package:mobile/data/models/remote_overview_sections.dart';
import '../chats/models.dart';
import 'models.dart';

abstract interface class DeviceOverviewScope {
  List<DeviceProject> get projects;

  List<DeviceWorktree> get worktrees;

  List<DeviceWorktree> get allWorktrees;
  bool get hasUnknownOwners;
  AttentionSectionsData get attention;
  bool includesWorktree(DeviceWorktree worktree);
  bool includesChat(DeviceChatRef chat);
  List<DeviceChatRef> chats(Iterable<DeviceChatRef> catalog);
}

final class EmptyOverviewScope implements DeviceOverviewScope {
  const EmptyOverviewScope();
  @override
  List<DeviceProject> get projects => const [];
  @override
  List<DeviceWorktree> get worktrees => const [];
  @override
  List<DeviceWorktree> get allWorktrees => const [];
  @override
  bool get hasUnknownOwners => false;
  @override
  AttentionSectionsData get attention => const AttentionSectionsData(
    awaitingApproval: [],
    unreadChats: [],
    inProgress: [],
    pipelinesRunning: [],
    pipelinesFinished: [],
  );
  @override
  bool includesWorktree(DeviceWorktree worktree) => false;
  @override
  bool includesChat(DeviceChatRef chat) => false;
  @override
  List<DeviceChatRef> chats(Iterable<DeviceChatRef> catalog) => const [];
}
