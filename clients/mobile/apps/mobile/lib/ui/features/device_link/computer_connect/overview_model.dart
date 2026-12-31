import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/remote_session.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/chats/recent_chat.dart';
import 'package:mobile/device_link/worktrees/models.dart';
import 'package:mobile/device_link/worktrees/overview_scope.dart';

export 'package:mobile/device_link/worktrees/overview_scope.dart';

enum WorktreeRead { loaded, unavailable, stale, sessionLost }

abstract interface class ComputerOverviewModel implements Listenable {
  bool get loading;

  bool get scopePending;
  String? get error;

  bool get hasInventory;

  bool get showingSaved;

  List<DeviceProject> get projects;
  List<DeviceWorktree> get worktrees;
  Set<String> get codeProjectIds;
  bool codeGraphBuilding(DeviceWorktree worktree);

  RemoteWorktree row(DeviceWorktree worktree);
  DeviceOverviewScope scope(WorkspaceContext context);

  List<DeviceChatRef> get catalog;

  List<DeviceChatRef>? get currentCatalog;
  List<DeviceChatWorkspace> get catalogWorkspaces;

  List<DeviceCoworkEntry> get coworkEntries;

  Future<List<DeviceCoworkEntry>> botEntries(String projectId);

  Future<DeviceChatRef?> workEntryChat(DeviceCoworkEntry entry);

  bool get hasRecents;

  List<DeviceRecentChat> recents(WorkspaceContext context);

  Future<void> refresh();

  Future<void> refreshSoon();

  Future<void> reloadWorktrees();

  Future<WorktreeRead> loadWorktree(DeviceWorktree worktree);

  Future<void> watch();

  void enterChat();

  set onRefreshStarted(VoidCallback? callback);
  void dispose();
}
