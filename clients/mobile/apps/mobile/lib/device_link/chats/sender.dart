import '../protocol.dart';
import 'attachments.dart';
import 'models.dart';

enum DeviceChatSendOutcome { accepted, uncertain }

final class DeviceChatCreationNotSent extends DeviceLinkException {
  const DeviceChatCreationNotSent(super.message);
}

final class DeviceChatPendingSend {
  DeviceChatPendingSend(
    this.ref,
    this.id,
    this.text, {
    this.dictated = false,
    this.attachmentPaths = const [],
  });
  final bool dictated;
  final DeviceChatRef ref;
  final String id, text;

  final List<String> attachmentPaths;
}

abstract interface class DeviceChatSender {
  Stream<void> get updates;

  DeviceChatPendingSend? get pendingSend;

  DeviceChatPendingSend? get confirmedSend;

  bool get sending;

  DeviceChatAttachments get attachments;

  void catalogChanged(List<DeviceChatWorkspace> workspaces);

  Future<DeviceChatRef> createChat(
    String workspaceId, {
    String? title,
    void Function(DeviceChatRef)? onCreated,
  });

  Future<void> createTab(
    String projectId,
    String worktreeId, {
    void Function(DeviceChatRef)? onCreated,
  });

  Future<DeviceChatSendOutcome> send(
    String text, {
    DeviceChatRef? chat,
    bool retry = false,
    bool dictated = false,
    List<String> attachmentPaths = const [],
  });

  Future<void> stop(DeviceChatRef chat);
  Future<void> dispose();
}
