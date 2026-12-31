import 'dart:typed_data';

enum FileViewerProblem {
  invalidPath,
  notFound,
  unsupported,
  permissionDenied,
  offline,
  timedOut,
  unavailable,
  sessionEnded,

  outdatedHost,

  tooLarge,

  changed,

  hidden,

  notSaved,
}

final class FileViewerException implements Exception {
  const FileViewerException(this.problem);

  final FileViewerProblem problem;

  @override
  String toString() => 'FileViewerException(${problem.name})';
}

final class FileViewerText {
  const FileViewerText({required this.contents, required this.truncated});

  final String contents;
  final bool truncated;
}

final class FileViewerChunk {
  const FileViewerChunk({
    required this.bytes,
    required this.sizeBytes,
    required this.version,
  });

  final Uint8List bytes;
  final int sizeBytes;
  final String version;
}

abstract interface class FileViewerSource {
  Future<FileViewerText> readText(String path);

  Future<Uint8List> readBytes(String path);

  Future<FileViewerChunk> readChunk(
    String path, {
    required int offset,
    required int length,
    String? version,
  });
}
