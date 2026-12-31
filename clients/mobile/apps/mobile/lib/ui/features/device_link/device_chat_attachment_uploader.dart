import 'dart:typed_data';

import 'package:mobile/data/models/chat_attachment.dart';
import 'package:mobile/device_link/chats/attachments.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/protocol.dart';
import 'package:mobile/ui/core/chat/view_models/chat_attachment_uploader.dart';

final class DeviceChatAttachmentUploader implements ChatAttachmentUploader {
  const DeviceChatAttachmentUploader(this._attachments, this._scope);

  final DeviceChatAttachments _attachments;
  final DeviceChatRef _scope;

  @override
  Future<ChatAttachmentRef> upload({
    required String filename,
    required String mediaType,
    required Uint8List bytes,
  }) async {
    final DeviceChatAttachment stored;
    try {
      stored = await _attachments.import(_scope, filename, bytes);
    } on DeviceLinkException catch (e) {
      throw ChatAttachmentUploadException(e.message);
    }
    return ChatAttachmentRef(
      attachmentId: stored.path,
      filename: stored.filename,
      mediaType: mediaType,
      size: stored.size,
      contentSha256: '',
      storageKind: 'path',
      source: 'computer',
    );
  }

  @override
  Future<void> delete(String attachmentId) =>
      _attachments.delete(_scope, attachmentId.split(RegExp(r'[/\\]')).last);
}
