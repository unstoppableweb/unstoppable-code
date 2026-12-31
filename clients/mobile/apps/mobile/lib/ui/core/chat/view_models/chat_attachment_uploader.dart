library;

import 'dart:typed_data';

import 'package:mobile/data/models/chat_attachment.dart';

abstract interface class ChatAttachmentUploader {
  Future<ChatAttachmentRef> upload({
    required String filename,
    required String mediaType,
    required Uint8List bytes,
  });

  Future<void> delete(String attachmentId);
}

class ChatAttachmentUploadException implements Exception {
  const ChatAttachmentUploadException(this.reason);

  final String? reason;

  @override
  String toString() => 'ChatAttachmentUploadException: $reason';
}
