import 'dart:typed_data';

import 'package:mobile/data/models/chat_attachment.dart';

class PickedAttachment {
  const PickedAttachment({
    required this.filename,
    required this.mediaType,
    required this.bytes,
  });

  final String filename;
  final String mediaType;
  final Uint8List bytes;
}

enum AttachmentPickerOutcome {
  picked,
  cancelled,
  permissionDenied,
  unavailable,
}

enum AttachmentPickerIssue { unavailable, tooLarge, tooMany }

class AttachmentPickResult {
  const AttachmentPickResult(
    this.outcome, [
    this.files = const [],
    this.issues = const {},
  ]);

  final AttachmentPickerOutcome outcome;
  final List<PickedAttachment> files;
  final Set<AttachmentPickerIssue> issues;

  static const cancelled = AttachmentPickResult(
    AttachmentPickerOutcome.cancelled,
  );
}

abstract interface class AttachmentPicker {
  Future<AttachmentPickResult> pickFromCamera({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  });
  Future<AttachmentPickResult> pickFromPhotoLibrary({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  });
  Future<AttachmentPickResult> pickFiles({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  });
}

abstract interface class RecoverableAttachmentPicker {
  Future<AttachmentPickResult> recoverLostMedia({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  });
}
