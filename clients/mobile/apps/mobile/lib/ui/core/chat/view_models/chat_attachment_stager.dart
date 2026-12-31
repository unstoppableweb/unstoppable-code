library;

import 'dart:async';
import 'dart:convert';

import 'package:mobile/data/models/chat_attachment.dart';
import 'package:mobile/services/attachment_picker.dart';

import 'chat_attachment_draft.dart';
import 'chat_attachment_uploader.dart';

export 'chat_attachment_draft.dart';
export 'chat_attachment_uploader.dart';

enum ChatAttachmentIssue {
  permissionDenied,
  unavailable,
  tooLarge,
  unsupportedType,
  tooMany,
}

final class ChatAttachmentStager {
  ChatAttachmentStager({
    required this._uploader,
    required this._picker,
    required this.onChanged,
    this.prepareUpload,
  });

  ChatAttachmentUploader? _uploader;
  final AttachmentPicker _picker;
  final void Function() onChanged;
  final Future<void> Function()? prepareUpload;

  final List<ChatAttachmentDraft> _drafts = [];
  List<ChatAttachmentDraft> get drafts => List.unmodifiable(_drafts);

  bool get isEmpty => _drafts.isEmpty;
  bool get hasUploadsInFlight =>
      _drafts.any((d) => d.status == ChatAttachmentStatus.uploading);
  bool get hasFailures =>
      _drafts.any((d) => d.status == ChatAttachmentStatus.failed);
  bool get canSend => !hasUploadsInFlight && !hasFailures;

  bool get isPicking => _picks > 0;

  ChatAttachmentIssue? _issue;
  ChatAttachmentIssue? takeIssue() {
    final issue = _issue;
    _issue = null;
    return issue;
  }

  String? _uploadError;

  String? takeUploadError() {
    final error = _uploadError;
    _uploadError = null;
    return error;
  }

  int _seq = 0;
  Future<void> _queue = Future.value();
  bool _disposed = false;
  bool _recoveringLostMedia = false;
  int _picks = 0;

  String _nextLocalId() => 'att-${++_seq}';

  Future<void> addFromCamera() =>
      _add((remaining) => _picker.pickFromCamera(maxFiles: remaining));
  Future<void> addFromPhotoLibrary() =>
      _add((remaining) => _picker.pickFromPhotoLibrary(maxFiles: remaining));
  Future<void> addFiles() =>
      _add((remaining) => _picker.pickFiles(maxFiles: remaining));

  Future<void> recoverLostMedia() async {
    if (_recoveringLostMedia) return;
    final RecoverableAttachmentPicker picker;
    if (_picker case final RecoverableAttachmentPicker recoverable) {
      picker = recoverable;
    } else {
      return;
    }
    _recoveringLostMedia = true;
    try {
      await _add((remaining) => picker.recoverLostMedia(maxFiles: remaining));
    } finally {
      _recoveringLostMedia = false;
    }
  }

  Future<void> _add(
    Future<AttachmentPickResult> Function(int remaining) pick,
  ) async {
    final remaining = kChatAttachmentsMaxPerMessage - _drafts.length;
    if (remaining <= 0) {
      _issue = ChatAttachmentIssue.tooMany;
      _notify();
      return;
    }
    final AttachmentPickResult result;
    _picks++;
    try {
      result = await pick(remaining);
    } finally {
      _picks--;
    }
    if (_disposed) return;
    switch (result.outcome) {
      case AttachmentPickerOutcome.cancelled:
        return;
      case AttachmentPickerOutcome.permissionDenied:
        _issue = ChatAttachmentIssue.permissionDenied;
        _notify();
        return;
      case AttachmentPickerOutcome.unavailable:
        _issue = ChatAttachmentIssue.unavailable;
        _notify();
        return;
      case AttachmentPickerOutcome.picked:
        break;
    }
    if (result.issues.contains(AttachmentPickerIssue.unavailable)) {
      _issue = ChatAttachmentIssue.unavailable;
    } else if (result.issues.contains(AttachmentPickerIssue.tooMany)) {
      _issue = ChatAttachmentIssue.tooMany;
    } else if (result.issues.contains(AttachmentPickerIssue.tooLarge)) {
      _issue = ChatAttachmentIssue.tooLarge;
    }
    final pending = <ChatAttachmentDraft>[];
    for (final file in result.files) {
      if (_drafts.length + pending.length >= kChatAttachmentsMaxPerMessage) {
        _issue = ChatAttachmentIssue.tooMany;
        break;
      }
      if (file.mediaType.isEmpty ||
          !kChatAttachmentMediaTypes.contains(file.mediaType)) {
        _issue = ChatAttachmentIssue.unsupportedType;
        continue;
      }
      if (file.bytes.length > kChatAttachmentMaxBytes) {
        _issue = ChatAttachmentIssue.tooLarge;
        continue;
      }
      pending.add(
        ChatAttachmentDraft(
          localId: _nextLocalId(),
          filename: _safeFilename(file.filename),
          mediaType: file.mediaType,
          bytes: file.bytes,
          status: _uploader == null
              ? ChatAttachmentStatus.staged
              : ChatAttachmentStatus.uploading,
        ),
      );
    }
    _drafts.addAll(pending);
    _notify();
    if (_uploader == null) return;
    await Future.wait(pending.map((draft) => _enqueueUpload(draft.localId)));
  }

  Future<void> uploadStaged(ChatAttachmentUploader uploader) async {
    _uploader = uploader;
    final staged = <String>[];
    for (final (index, draft) in _drafts.indexed) {
      if (draft.status != ChatAttachmentStatus.staged) continue;
      _drafts[index] = draft.copyWith(status: ChatAttachmentStatus.uploading);
      staged.add(draft.localId);
    }
    if (staged.isEmpty) return;
    _notify();
    await Future.wait(staged.map(_enqueueUpload));
  }

  static final RegExp _unsafeFilenameCharacters = RegExp(
    r'[<>:"|?*\\/\u0000-\u001f\u007f]',
  );

  static final RegExp _reservedDeviceStem = RegExp(
    r'^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$',
    caseSensitive: false,
  );

  static String _safeFilename(String filename) {
    var named = filename.replaceAll(_unsafeFilenameCharacters, '_').trim();
    named = _stripTrailingDotsAndSpaces(named);
    if (named.isEmpty) named = 'attachment';
    final dot = named.indexOf('.');
    final stem = dot == -1 ? named : named.substring(0, dot);
    final normalizedStem = _normalizePortableStem(stem);
    if (_reservedDeviceStem.hasMatch(stem) ||
        _reservedDeviceStem.hasMatch(normalizedStem)) {
      named = 'file-$named';
    }
    named = _truncatePreservingExtension(named);
    named = _stripTrailingDotsAndSpaces(named);
    return named.isEmpty ? 'attachment' : named;
  }

  static String _stripTrailingDotsAndSpaces(String value) {
    var end = value.length;
    while (end > 0 && (value[end - 1] == '.' || value[end - 1] == ' ')) {
      end -= 1;
    }
    return value.substring(0, end);
  }

  static String _normalizePortableStem(String value) {
    return value
        .trim()
        .toLowerCase()
        .replaceAll(RegExp('[^a-z0-9]+'), '-')
        .replaceAll(RegExp(r'(^-|-$)'), '');
  }

  static String _truncatePreservingExtension(String named) {
    const max = kChatAttachmentFilenameMaxBytes;
    if (utf8.encode(named).length <= max) return named;
    final dot = named.lastIndexOf('.');
    final extension = dot > 0 ? named.substring(dot) : '';
    final extensionBytes = utf8.encode(extension).length;
    if (extension.isEmpty || extensionBytes >= max) {
      return _truncateUtf8(named, max);
    }
    return _truncateUtf8(named.substring(0, dot), max - extensionBytes) +
        extension;
  }

  static String _truncateUtf8(String value, int maxBytes) {
    var bytes = 0;
    final result = StringBuffer();
    for (final rune in value.runes) {
      final character = String.fromCharCode(rune);
      final characterBytes = utf8.encode(character).length;
      if (bytes + characterBytes > maxBytes) break;
      result.write(character);
      bytes += characterBytes;
    }
    return result.toString();
  }

  Future<void> _enqueueUpload(String localId) {
    final run = _queue.then((_) => _upload(localId));
    _queue = run.catchError((_) {});
    return run;
  }

  Future<void> _upload(String localId) async {
    final index = _drafts.indexWhere((d) => d.localId == localId);
    final uploader = _uploader;
    if (index == -1 || uploader == null) return;
    final draft = _drafts[index];
    try {
      await prepareUpload?.call();
      if (_disposed || _drafts.every((draft) => draft.localId != localId)) {
        return;
      }
      final uploaded = await uploader.upload(
        filename: draft.filename,
        mediaType: draft.mediaType,
        bytes: draft.bytes,
      );
      if (_drafts.every((draft) => draft.localId != localId)) {
        await _deleteAttachmentRef(uploader, uploaded);
        return;
      }
      _replace(
        localId,
        (d) => d.copyWith(
          status: ChatAttachmentStatus.ready,
          uploaded: uploaded,
          clearError: true,
        ),
      );
    } on ChatAttachmentUploadException catch (e) {
      _fail(localId, _uploadFailureMessage(e.reason, draft.filename));
    } catch (_) {
      _fail(localId, _uploadFailureMessage(null, draft.filename));
    }
  }

  void _fail(String localId, String message) {
    _uploadError = message;
    if (_disposed) return;
    final index = _drafts.indexWhere((d) => d.localId == localId);
    if (index != -1) {
      _drafts[index] = _drafts[index].copyWith(
        status: ChatAttachmentStatus.failed,
        error: message,
      );
    }
    _notify();
  }

  static String _uploadFailureMessage(String? reason, String filename) {
    final lowered = reason?.toLowerCase() ?? '';
    if (lowered.contains('too large')) {
      return 'Attach files of 10 MB or smaller.';
    }
    if (lowered.contains('media type')) {
      return 'Attach images, PDFs, Office documents, or text files.';
    }
    if (lowered.contains('too many attachment')) {
      return 'Wait for the current uploads to finish, then try again.';
    }
    return "Couldn't upload $filename. Retry or remove it.";
  }

  void _replace(
    String localId,
    ChatAttachmentDraft Function(ChatAttachmentDraft) update,
  ) {
    if (_disposed) return;
    final index = _drafts.indexWhere((d) => d.localId == localId);
    if (index == -1) return;
    _drafts[index] = update(_drafts[index]);
    _notify();
  }

  Future<void> retry(String localId) async {
    final index = _drafts.indexWhere((d) => d.localId == localId);
    if (index == -1 || _drafts[index].status != ChatAttachmentStatus.failed) {
      return;
    }
    _drafts[index] = _drafts[index].copyWith(
      status: ChatAttachmentStatus.uploading,
      clearError: true,
    );
    _notify();
    await _enqueueUpload(localId);
  }

  Future<void> remove(String localId) async {
    final index = _drafts.indexWhere((d) => d.localId == localId);
    if (index == -1) return;
    final draft = _drafts.removeAt(index);
    _notify();
    await _deleteUploaded(draft);
  }

  Future<void> _deleteUploaded(ChatAttachmentDraft draft) async {
    final uploaded = draft.uploaded;
    final uploader = _uploader;
    if (uploaded == null || uploader == null) return;
    await _deleteAttachmentRef(uploader, uploaded);
  }

  Future<void> _deleteAttachmentRef(
    ChatAttachmentUploader uploader,
    ChatAttachmentRef uploaded,
  ) async {
    try {
      await uploader.delete(uploaded.attachmentId);
    } catch (_) {}
  }

  List<ChatAttachmentDraft> takeForSend() {
    final ready = _drafts
        .where((d) => d.status == ChatAttachmentStatus.ready)
        .toList(growable: false);
    _drafts.removeWhere((d) => d.status == ChatAttachmentStatus.ready);
    _notify();
    return ready;
  }

  void restore(List<ChatAttachmentDraft> drafts) {
    _restore(drafts, reupload: false);
  }

  Future<void> restoreForNewSession(List<ChatAttachmentDraft> drafts) async {
    final localIds = _restore(drafts, reupload: true);
    await Future.wait(localIds.map(_enqueueUpload));
  }

  List<String> _restore(
    List<ChatAttachmentDraft> drafts, {
    required bool reupload,
  }) {
    final restored = drafts
        .take(kChatAttachmentsMaxPerMessage)
        .map(
          (draft) => draft.copyWith(
            localId: _nextLocalId(),
            status: reupload ? ChatAttachmentStatus.uploading : null,
            clearUploaded: reupload,
            clearError: reupload,
          ),
        )
        .toList(growable: false);
    final currentCapacity = kChatAttachmentsMaxPerMessage - restored.length;
    final overflow = <ChatAttachmentDraft>[
      ...drafts.skip(kChatAttachmentsMaxPerMessage),
      if (_drafts.length > currentCapacity) ..._drafts.sublist(currentCapacity),
    ];
    if (_drafts.length > currentCapacity) {
      _drafts.removeRange(currentCapacity, _drafts.length);
    }
    _drafts.insertAll(0, restored);
    if (overflow.isNotEmpty) {
      _issue = ChatAttachmentIssue.tooMany;
      unawaited(Future.wait(overflow.map(_deleteUploaded)));
    }
    _notify();
    return reupload
        ? restored.map((draft) => draft.localId).toList(growable: false)
        : const [];
  }

  void invalidateUploads() {
    final stale = <ChatAttachmentDraft>[];
    for (final (index, draft) in _drafts.indexed) {
      if (draft.status == ChatAttachmentStatus.failed) continue;
      stale.add(draft);
      _drafts[index] = draft.copyWith(
        localId: _nextLocalId(),
        status: ChatAttachmentStatus.failed,
        error: _uploadFailureMessage(null, draft.filename),
        clearUploaded: true,
      );
    }
    if (stale.isEmpty) return;
    _notify();
    unawaited(Future.wait(stale.map(_deleteUploaded)));
  }

  Future<void> discardAll() async {
    final drafts = List<ChatAttachmentDraft>.from(_drafts);
    _drafts.clear();
    _notify();
    for (final draft in drafts) {
      await _deleteUploaded(draft);
    }
  }

  void _notify() {
    if (_disposed) return;
    onChanged();
  }

  void dispose() {
    _disposed = true;
  }
}
