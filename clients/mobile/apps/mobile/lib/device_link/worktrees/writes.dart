import 'package:flutter/foundation.dart';

import 'models.dart';

final class DeviceCreatedWorktree {
  const DeviceCreatedWorktree(this.projectId, this.id, this.name);
  final String projectId, id, name;
}

abstract interface class DeviceWorktreeAttempt {
  String get projectId;

  String? get worktreeId;

  bool get canRetry;
}

abstract interface class DeviceWorktreeCreation {
  DeviceWorktreeAttempt attempt(
    String projectId, {
    String? baseBranch,
    VoidCallback? onChanged,
  });

  Future<DeviceCreatedWorktree> create(DeviceWorktreeAttempt attempt);

  void release(DeviceWorktreeAttempt attempt);

  void setConnected(bool value);
  Future<void> dispose();
}

abstract interface class DeviceWorktreeArchive implements Listenable {
  bool isArchiving(DeviceWorktree worktree);

  Future<void> archive(DeviceWorktree worktree);
  void dispose();
}
