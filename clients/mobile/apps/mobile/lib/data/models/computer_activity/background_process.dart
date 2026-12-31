library;

enum RemoteBackgroundProcessKind {
  agent('agent'),
  bash('bash'),
  task('task'),
  workflow('workflow'),
  unknown('unknown');

  const RemoteBackgroundProcessKind(this.wire);

  final String wire;

  static RemoteBackgroundProcessKind fromWire(Object? wire) {
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return unknown;
  }
}

enum RemoteBackgroundProcessStatus {
  queued('queued'),
  running('running'),
  completed('completed'),
  failed('failed'),
  stopped('stopped'),
  unknown('unknown');

  const RemoteBackgroundProcessStatus(this.wire);

  final String wire;

  static RemoteBackgroundProcessStatus fromWire(Object? wire) {
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return unknown;
  }
}

class RemoteBackgroundProcess {
  const RemoteBackgroundProcess({
    required this.localId,
    required this.workspaceLocalId,
    required this.worktreeLocalId,
    required this.chatId,
    required this.toolUseId,
    required this.kind,
    required this.description,
    required this.status,
    required this.canStop,
    this.taskId,
    this.startedAt,
    this.updatedAt,
    this.summary,
    this.lastDescription,
  });

  static RemoteBackgroundProcess? fromJson(Object? value, {String? localId}) {
    if (value is! Map<String, dynamic>) return null;
    final id = localId ?? _nonEmpty(value['localId']);
    final workspaceLocalId = _nonEmpty(value['workspaceLocalId']);
    final worktreeLocalId = _nonEmpty(value['worktreeLocalId']);
    final chatId = _nonEmpty(value['chatId']);
    if (id == null ||
        workspaceLocalId == null ||
        worktreeLocalId == null ||
        chatId == null) {
      return null;
    }
    return RemoteBackgroundProcess(
      localId: id,
      workspaceLocalId: workspaceLocalId,
      worktreeLocalId: worktreeLocalId,
      chatId: chatId,
      toolUseId: _string(value['toolUseId']),
      taskId: _nonEmpty(value['taskId']),
      kind: RemoteBackgroundProcessKind.fromWire(value['kind']),
      description: _string(value['description']),
      status: RemoteBackgroundProcessStatus.fromWire(value['status']),
      startedAt: _intOrNull(value['startedAt']),
      updatedAt: _intOrNull(value['updatedAt']),
      summary: _nonEmpty(value['summary']),
      lastDescription: _nonEmpty(value['lastDescription']),
      canStop: value['canStop'] == true,
    );
  }

  final String localId;
  final String workspaceLocalId;
  final String worktreeLocalId;
  final String chatId;

  final String toolUseId;

  final String? taskId;
  final RemoteBackgroundProcessKind kind;
  final String description;
  final RemoteBackgroundProcessStatus status;

  final int? startedAt;
  final int? updatedAt;

  final String? summary;

  final String? lastDescription;

  final bool canStop;

  Map<String, dynamic> toJson() => {
    'localId': localId,
    'workspaceLocalId': workspaceLocalId,
    'worktreeLocalId': worktreeLocalId,
    'chatId': chatId,
    'toolUseId': toolUseId,
    'taskId': ?taskId,
    'kind': kind.wire,
    'description': description,
    'status': status.wire,
    'startedAt': ?startedAt,
    'updatedAt': ?updatedAt,
    'summary': ?summary,
    'lastDescription': ?lastDescription,
    'canStop': canStop,
  };
}

String? _nonEmpty(Object? value) =>
    value is String && value.isNotEmpty ? value : null;

String _string(Object? value) => value is String ? value : '';

int? _intOrNull(Object? value) =>
    value is num && value.isFinite ? value.toInt() : null;
