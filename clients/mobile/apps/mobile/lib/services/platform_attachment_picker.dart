import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart'
    show MissingPluginException, PlatformException;
import 'package:image_picker/image_picker.dart';
import 'package:mobile/data/models/chat_attachment.dart';

import 'attachment_picker.dart';

String? resolvePickedMediaType({String? reported, required String filename}) {
  return chatAttachmentMediaTypeForFilename(filename);
}

const List<String> kAttachmentPickerExtensions = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'pdf',
  'docx',
  'xlsx',
  'txt',
  'md',
  'csv',
  'html',
  'json',
];

typedef FilePickerDelegate =
    Future<List<PlatformFile>> Function({
      required FileType type,
      required List<String>? allowedExtensions,
    });

Future<List<PlatformFile>> _pickFilesWithFilePicker({
  required FileType type,
  required List<String>? allowedExtensions,
}) => FilePicker.pickFiles(type: type, allowedExtensions: allowedExtensions);

final class PlatformAttachmentPicker
    implements AttachmentPicker, RecoverableAttachmentPicker {
  PlatformAttachmentPicker({
    ImagePicker? imagePicker,
    FilePickerDelegate? filePicker,
    this.onFilesRead,
  }) : _imagePicker = imagePicker ?? ImagePicker(),
       _filePicker = filePicker ?? _pickFilesWithFilePicker;

  final ImagePicker _imagePicker;

  final Future<void> Function(Iterable<String> paths)? onFilesRead;

  Future<void> _recordFiles(Iterable<String> paths) async {
    try {
      await onFilesRead?.call(paths);
    } catch (_) {}
  }

  final FilePickerDelegate _filePicker;

  Future<({PickedAttachment? attachment, bool tooLarge, bool unavailable})>
  _fromXFile(XFile file) async {
    final filename = file.name.isEmpty ? 'photo.jpg' : file.name;
    try {
      if (await file.length() > kChatAttachmentMaxBytes) {
        return (attachment: null, tooLarge: true, unavailable: false);
      }
      final read = await _readBoundedBytes(
        file.openRead(0, kChatAttachmentMaxBytes + 1),
      );
      if (read.tooLarge) {
        return (attachment: null, tooLarge: true, unavailable: false);
      }
      return (
        attachment: PickedAttachment(
          filename: filename,
          mediaType:
              resolvePickedMediaType(
                reported: file.mimeType,
                filename: filename,
              ) ??
              '',
          bytes: read.bytes,
        ),
        tooLarge: false,
        unavailable: false,
      );
    } on Exception {
      return (attachment: null, tooLarge: false, unavailable: true);
    }
  }

  @override
  Future<AttachmentPickResult> pickFromCamera({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    if (maxFiles <= 0) return _tooManyResult;
    try {
      final file = await _imagePicker.pickImage(
        source: ImageSource.camera,
        requestFullMetadata: false,
      );
      if (file == null) return AttachmentPickResult.cancelled;
      final read = await _fromXFile(file);
      await _recordFiles([file.path]);
      if (read.unavailable) {
        return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
      }
      return AttachmentPickResult(
        AttachmentPickerOutcome.picked,
        [?read.attachment],
        {if (read.tooLarge) AttachmentPickerIssue.tooLarge},
      );
    } on PlatformException catch (e) {
      return AttachmentPickResult(_outcomeForPlatformError(e.code));
    } on MissingPluginException {
      return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
    }
  }

  @override
  Future<AttachmentPickResult> pickFromPhotoLibrary({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    if (maxFiles <= 0) return _tooManyResult;
    try {
      final files = await _imagePicker.pickMultiImage(
        requestFullMetadata: false,
        limit: maxFiles,
      );
      return await _resultFromXFiles(files, maxFiles: maxFiles);
    } on PlatformException catch (e) {
      return AttachmentPickResult(_outcomeForPlatformError(e.code));
    } on MissingPluginException {
      return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
    }
  }

  @override
  Future<AttachmentPickResult> recoverLostMedia({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    if (maxFiles <= 0) return _tooManyResult;
    try {
      final response = await _imagePicker.retrieveLostData();
      if (response.isEmpty) return AttachmentPickResult.cancelled;
      if (response.exception case final exception?) {
        return AttachmentPickResult(_outcomeForPlatformError(exception.code));
      }
      if (response.type == RetrieveType.video) {
        return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
      }
      final files = response.files ?? [?response.file];
      return await _resultFromXFiles(files, maxFiles: maxFiles);
    } on PlatformException catch (e) {
      return AttachmentPickResult(_outcomeForPlatformError(e.code));
    } on MissingPluginException {
      return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
    } on UnimplementedError {
      return AttachmentPickResult.cancelled;
    }
  }

  Future<AttachmentPickResult> _resultFromXFiles(
    List<XFile> files, {
    required int maxFiles,
  }) async {
    if (files.isEmpty) return AttachmentPickResult.cancelled;
    final picked = <PickedAttachment>[];
    var tooLarge = false;
    var unavailable = false;
    for (final file in files.take(maxFiles)) {
      final read = await _fromXFile(file);
      if (read.tooLarge) {
        tooLarge = true;
      } else if (read.unavailable) {
        unavailable = true;
      } else if (read.attachment case final attachment?) {
        picked.add(attachment);
      }
    }
    await _recordFiles(files.map((file) => file.path));
    if (picked.isEmpty && unavailable && !tooLarge) {
      return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
    }
    return AttachmentPickResult(AttachmentPickerOutcome.picked, picked, {
      if (unavailable) AttachmentPickerIssue.unavailable,
      if (files.length > maxFiles) AttachmentPickerIssue.tooMany,
      if (tooLarge) AttachmentPickerIssue.tooLarge,
    });
  }

  @override
  Future<AttachmentPickResult> pickFiles({
    int maxFiles = kChatAttachmentsMaxPerMessage,
  }) async {
    if (maxFiles <= 0) return _tooManyResult;
    final List<PlatformFile> result;
    try {
      result = await _filePicker(
        type: FileType.custom,
        allowedExtensions: kAttachmentPickerExtensions,
      );
    } on PlatformException catch (e) {
      return AttachmentPickResult(_outcomeForPlatformError(e.code));
    } on MissingPluginException {
      return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
    }
    if (result.isEmpty) {
      return AttachmentPickResult.cancelled;
    }
    final picked = <PickedAttachment>[];
    var tooLarge = false;
    var unavailable = false;
    for (final file in result.take(maxFiles)) {
      if ((file.lengthSync() ?? 0) > kChatAttachmentMaxBytes) {
        tooLarge = true;
        continue;
      }
      final Uint8List? bytes;
      try {
        final read = await _readPlatformFile(file);
        if (read.tooLarge) {
          tooLarge = true;
          continue;
        }
        bytes = read.bytes;
      } catch (_) {
        unavailable = true;
        continue;
      }
      if (bytes == null) {
        unavailable = true;
        continue;
      }
      if (bytes.length > kChatAttachmentMaxBytes) {
        tooLarge = true;
        continue;
      }
      picked.add(
        PickedAttachment(
          filename: file.name,
          mediaType:
              resolvePickedMediaType(reported: null, filename: file.name) ?? '',
          bytes: bytes,
        ),
      );
    }
    await _recordFiles(result.map((file) => file.path).whereType<String>());
    if (picked.isEmpty && unavailable && !tooLarge) {
      return const AttachmentPickResult(AttachmentPickerOutcome.unavailable);
    }
    return AttachmentPickResult(AttachmentPickerOutcome.picked, picked, {
      if (unavailable) AttachmentPickerIssue.unavailable,
      if (tooLarge) AttachmentPickerIssue.tooLarge,
      if (result.length > maxFiles) AttachmentPickerIssue.tooMany,
    });
  }

  static const _tooManyResult = AttachmentPickResult(
    AttachmentPickerOutcome.picked,
    [],
    {AttachmentPickerIssue.tooMany},
  );

  Future<({Uint8List? bytes, bool tooLarge})> _readPlatformFile(
    PlatformFile file,
  ) async {
    final read = await _readBoundedBytes(file.readAsByteStream());
    return (bytes: read.bytes, tooLarge: read.tooLarge);
  }

  Future<({Uint8List bytes, bool tooLarge})> _readBoundedBytes(
    Stream<List<int>> stream,
  ) async {
    final builder = BytesBuilder(copy: false);
    var length = 0;
    await for (final chunk in stream) {
      length += chunk.length;
      if (length > kChatAttachmentMaxBytes) {
        return (bytes: Uint8List(0), tooLarge: true);
      }
      builder.add(chunk);
    }
    return (bytes: builder.takeBytes(), tooLarge: false);
  }

  AttachmentPickerOutcome _outcomeForPlatformError(String code) {
    return switch (code) {
      'camera_access_denied' ||
      'photo_access_denied' => AttachmentPickerOutcome.permissionDenied,
      _ => AttachmentPickerOutcome.unavailable,
    };
  }
}
