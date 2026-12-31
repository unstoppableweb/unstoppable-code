import 'dart:collection';

import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:mobile/data/models/chat_visual.dart';

ChatVisual rustChatVisual({
  required String projectId,
  required String worktreeId,
  required String chatId,
  required String messageId,
  required String toolUseId,
  required core.VisualRefView visual,
}) => ChatVisual(
  projectId: projectId,
  worktreeId: worktreeId,
  chatId: chatId,
  messageId: messageId,
  toolUseId: toolUseId,
  visualId: visual.visualId,
  title: visual.title,
  byteLength: visual.byteLength,
  sha256: visual.sha256,
  maxHeight: visual.maxHeight,
  heights: visual.heights == null
      ? null
      : [
          for (final hint in visual.heights!)
            (width: hint.width, height: hint.height),
        ],
);

final class RustChatVisuals implements ChatVisualSource {
  RustChatVisuals(this._service, {this.cacheBytes = 16 * 1024 * 1024});

  final core.VisualsService _service;
  final int cacheBytes;
  final LinkedHashMap<ChatVisual, String> _documents = LinkedHashMap();
  final _reads = <ChatVisual, _SharedRead>{};
  int _bytes = 0;

  @override
  ChatVisualRead read(ChatVisual visual) {
    if (_documents.remove(visual) case final held?) {
      _documents[visual] = held;
      return _Read(Future.value(held), () {});
    }
    final shared = _reads[visual] ??= _start(visual);
    shared.readers++;
    return _Read(shared.document, () {
      if (--shared.readers > 0 || _reads[visual] != shared) return;
      _reads.remove(visual);
      shared.stop();
    });
  }

  _SharedRead _start(ChatVisual visual) {
    final read = _service.open(
      owner: core.VisualOwnerView(
        projectId: visual.projectId,
        worktreeId: visual.worktreeId,
        chatId: visual.chatId,
        messageId: visual.messageId,
        toolUseId: visual.toolUseId,
      ),
      visual: core.VisualRefView(
        visualId: visual.visualId,
        byteLength: visual.byteLength,
        sha256: visual.sha256,
        title: visual.title,
        maxHeight: visual.maxHeight,
        heights: visual.heights == null
            ? null
            : [
                for (final hint in visual.heights!)
                  core.VisualHeightView(width: hint.width, height: hint.height),
              ],
      ),
    );
    late final _SharedRead shared;
    return shared = _SharedRead(
      _fetch(visual, read).whenComplete(() {
        if (_reads[visual] == shared) _reads.remove(visual);
      }),
      read.stop,
    );
  }

  Future<String?> _fetch(ChatVisual visual, core.VisualRead read) async {
    final core.VisualOutcome outcome;
    try {
      outcome = await read.document();
    } on core.CoreFailure {
      throw const ChatVisualException(ChatVisualProblem.offline);
    }
    switch (outcome) {
      case core.VisualOutcome_Problem(:final problem):
        throw ChatVisualException(switch (problem) {
          core.VisualProblem.outdatedHost => ChatVisualProblem.outdatedHost,
          core.VisualProblem.offline => ChatVisualProblem.offline,
          core.VisualProblem.unavailable => ChatVisualProblem.unavailable,
          core.VisualProblem.damaged => ChatVisualProblem.damaged,
        });
      case core.VisualOutcome_Document(:final html):
        _keep(visual, html);
        return html;
      case core.VisualOutcome_Stopped():
        return null;
    }
  }

  void _keep(ChatVisual visual, String html) {
    if (_documents.remove(visual) == null) _bytes += visual.byteLength;
    _documents[visual] = html;
    while (_bytes > cacheBytes && _documents.length > 1) {
      final oldest = _documents.keys.first;
      _documents.remove(oldest);
      _bytes -= oldest.byteLength;
    }
  }
}

final class _SharedRead {
  _SharedRead(this.document, this.stop);

  final Future<String?> document;
  final void Function() stop;
  int readers = 0;
}

final class _Read implements ChatVisualRead {
  _Read(this.document, this._leave);

  @override
  final Future<String?> document;
  final void Function() _leave;
  bool _cancelled = false;

  @override
  void cancel() {
    if (_cancelled) return;
    _cancelled = true;
    _leave();
  }
}
