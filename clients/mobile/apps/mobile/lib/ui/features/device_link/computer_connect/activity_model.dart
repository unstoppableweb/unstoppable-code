import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:mobile/data/models/computer_activity/activity.dart';
import 'package:mobile/data/models/computer_activity/pr.dart';
import 'package:mobile/data/models/computer_activity/pr_progress.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/files/changed_files_grouping.dart';
import 'package:mobile/ui/core/files/changed_files_load_status.dart';

import 'pipelines_model.dart';

final class DeviceActivityView {
  const DeviceActivityView({
    required this.activity,
    required this.filesStatus,
    this.errors = const [],
    this.insertions = 0,
    this.deletions = 0,
    this.prRepos,
    this.prBusy = false,
    this.prProgress,
    this.prError,
    this.hookError,
    this.todoUnavailableReason,
    this.fileSections = const [],
  });

  final RemoteWorktreeActivity activity;

  final ChangedFilesLoadStatus filesStatus;

  final List<String> errors;

  final int insertions, deletions;

  final List<RemotePrRepo>? prRepos;
  final bool prBusy;
  final RemotePrProgressState? prProgress;
  final String? prError;
  final String? hookError;
  final String? todoUnavailableReason;

  final List<ChangedFilesSection> fileSections;
}

typedef ComputerFileDiffKey = ({
  String projectId,
  String worktreeId,
  String? repoId,
  String path,
  bool committed,
});

abstract interface class ComputerActivity {
  Stream<void> get updates;

  DeviceActivityView view(DeviceChatRef ref);

  void Function() watch(DeviceChatRef ref);

  Future<void> load(DeviceChatRef ref);

  Future<void> setHookPaused(DeviceChatRef ref, String hookKey, bool paused);

  Future<Map<String, dynamic>> runPrAction(
    DeviceChatRef ref,
    RemotePrAction action, {
    String? repoId,
    RemotePrActionIdentity? identity,
    bool confirmUnresolvedComments = false,
  });

  void setWorkspaceKind(String id, String kind);
  String? workspaceKind(String id);

  ComputerFileDiffs get diffs;

  ComputerPipelines get pipelines;

  Future<void> dispose();
}

abstract interface class ComputerFileDiffs {
  Stream<ComputerFileDiffKey> get updates;
  ComputerFileDiffKey key(DeviceWorktreeRef ref, RemoteChangedFile file);

  core.FileDiffView view(DeviceWorktreeRef ref, RemoteChangedFile file);

  void Function() watch(DeviceWorktreeRef ref, RemoteChangedFile file);
  Future<void> refresh(DeviceWorktreeRef ref, RemoteChangedFile file);
}
