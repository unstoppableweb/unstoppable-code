import '../chats/models.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/data/models/remote_session.dart';

final class DeviceProject {
  DeviceProject({
    required this.id,
    required this.name,
    required this.type,
    this.color,
    this.temporary = false,
    this.alwaysShow = true,
    this.ownerContext,
    this.order,
  });
  final String id, name, type;
  final String? color;
  final bool temporary, alwaysShow;
  final num? order;

  RemoteWorkspace get workspace => RemoteWorkspace(
    localId: id,
    name: name,
    type: RemoteWorkspaceType.fromWire(type),
    color: color,
    temporary: temporary,
    alwaysShow: alwaysShow,
    order: order,
    ownerContext: ownerContext,
  );

  final WorkspaceContext? ownerContext;
}

final class DeviceWorktree {
  DeviceWorktree({
    required this.projectId,
    required this.projectName,
    required this.id,
    required this.name,
    required this.savedStatus,
    this.projection,
    this.pipelineStatus,
    this.order,
    this.hidden = false,
  });
  final String projectId, projectName, id, name;
  final String? savedStatus;
  final num? order;
  final bool hidden;

  final Map<String, dynamic>? projection;

  final String? pipelineStatus;
  List<DeviceChatRef> chats = [];
  int? inventoryInstance;
  int chatReadSequence = 0;
  String status = 'Loading';
  String? activeChatId;
  bool unread = false, pendingQuestion = false, pendingApproval = false;
  bool isStreaming = false;
  final workingChats = <String>{};
  Map<String, dynamic> get scope => {'projectId': projectId, 'worktreeId': id};
  String get key => '$projectId/$id';
}
