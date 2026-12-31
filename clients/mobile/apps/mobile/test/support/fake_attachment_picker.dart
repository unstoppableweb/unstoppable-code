import 'dart:async';
import 'dart:typed_data';

import 'package:mobile/data/models/remote_chat.dart';
import 'package:mobile/services/attachment_picker.dart';

class FakeAttachmentPicker
    implements AttachmentPicker, RecoverableAttachmentPicker {
  AttachmentPickResult next = AttachmentPickResult.cancelled;
  AttachmentPickResult lost = AttachmentPickResult.cancelled;
  int cameraCalls = 0;
  int libraryCalls = 0;
  int filesCalls = 0;
  int recoverLostMediaCalls = 0;

  Completer<AttachmentPickResult>? held;

  Future<AttachmentPickResult> _result(AttachmentPickResult value) {
    final pick = held;
    held = null;
    return pick?.future ?? Future.value(value);
  }

  static PickedAttachment file(
    String name, {
    String mediaType = 'image/png',
    int size = 3,
    Uint8List? bytes,
  }) => PickedAttachment(
    filename: name,
    mediaType: mediaType,
    bytes: bytes ?? Uint8List(size),
  );

  @override
  Future<AttachmentPickResult> pickFromCamera({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    cameraCalls += 1;
    return _result(next);
  }

  @override
  Future<AttachmentPickResult> pickFromPhotoLibrary({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    libraryCalls += 1;
    return _result(next);
  }

  @override
  Future<AttachmentPickResult> pickFiles({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    filesCalls += 1;
    return _result(next);
  }

  @override
  Future<AttachmentPickResult> recoverLostMedia({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    recoverLostMediaCalls += 1;
    return _result(lost);
  }
}
