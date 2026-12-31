import 'dart:typed_data';

import 'models.dart';

final class DeviceChatAttachment {
  const DeviceChatAttachment({
    required this.filename,
    required this.path,
    required this.size,
  });

  final String filename;

  final String path;
  final int size;
}

abstract interface class DeviceChatAttachments {
  Future<DeviceChatAttachment> import(
    DeviceChatRef scope,
    String filename,
    Uint8List bytes,
  );

  Future<void> delete(DeviceChatRef scope, String filename);
}
