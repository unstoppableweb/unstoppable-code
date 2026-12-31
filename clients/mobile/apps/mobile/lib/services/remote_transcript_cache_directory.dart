library;

import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

Future<void> deleteRetiredRemoteTranscripts({
  Future<Directory> Function() applicationSupport =
      getApplicationSupportDirectory,
}) async {
  try {
    final root = await applicationSupport();
    final directory = Directory(p.join(root.path, 'remote-transcripts'));
    if (await directory.exists()) await directory.delete(recursive: true);
  } catch (error) {
    debugPrint('Retired transcript cache cleanup failed: $error');
  }
}
