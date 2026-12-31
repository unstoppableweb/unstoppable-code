library;

import 'dart:typed_data';

import 'package:mobile/data/models/chat_attachment.dart';

enum ChatAttachmentStatus { staged, uploading, ready, failed }

class ChatAttachmentDraft {
  const ChatAttachmentDraft({
    required this.localId,
    required this.filename,
    required this.mediaType,
    required this.bytes,
    required this.status,
    this.uploaded,
    this.error,
  });

  final String localId;
  final String filename;
  final String mediaType;
  final Uint8List bytes;
  final ChatAttachmentStatus status;
  final ChatAttachmentRef? uploaded;
  final String? error;

  bool get isImage => mediaType.startsWith('image/');

  ChatAttachmentDraft copyWith({
    String? localId,
    ChatAttachmentStatus? status,
    ChatAttachmentRef? uploaded,
    String? error,
    bool clearError = false,
    bool clearUploaded = false,
  }) => ChatAttachmentDraft(
    localId: localId ?? this.localId,
    filename: filename,
    mediaType: mediaType,
    bytes: bytes,
    status: status ?? this.status,
    uploaded: clearUploaded ? null : (uploaded ?? this.uploaded),
    error: clearError ? null : (error ?? this.error),
  );
}
