import 'dart:async';
import 'dart:collection';

import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/chat_content.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/device_link/chats/models.dart';

typedef RustPartReader = ChatPart Function(core.PartView part);

ChatOutputRef? rustOutputRef(String? toolUseId, core.OutputRefView? output) =>
    toolUseId == null || output == null
    ? null
    : (
        toolUseId: toolUseId,
        messageId: output.messageId,
        byteLength: output.byteLength,
        sha256: output.sha256,
        encoding: output.encoding,
      );

final class RustChatImages {
  RustChatImages({this.cacheBytes = 32 * 1024 * 1024});

  final int cacheBytes;
  final LinkedHashMap<(String, ChatImageRef), Uint8List> _held =
      LinkedHashMap();
  int _bytes = 0;

  Uint8List? operator []((String, ChatImageRef) key) {
    final held = _held.remove(key);
    if (held != null) _held[key] = held;
    return held;
  }

  void remove((String, ChatImageRef) key) =>
      _bytes -= _held.remove(key)?.length ?? 0;

  void operator []=((String, ChatImageRef) key, Uint8List bytes) {
    _bytes += bytes.length - (_held.remove(key)?.length ?? 0);
    _held[key] = bytes;
    while (_bytes > cacheBytes && _held.length > 1) {
      _bytes -= _held.remove(_held.keys.first)?.length ?? 0;
    }
  }
}

final class RustChatContent implements ChatContentSource {
  RustChatContent(
    this._chats,
    this._chat,
    this._images,
    this._part, {
    required this.changes,
  });

  final core.ChatsService _chats;
  final DeviceChatRef _chat;
  final RustChatImages _images;
  final RustPartReader _part;
  late final core.ChatContentService _service = _chats.content();
  final _reads = <ChatImageRef, Future<Uint8List>>{};
  final _steps = <String, (List<core.PartView>, List<ChatPart>)>{};

  @override
  final Listenable changes;

  core.ContentChatView get _address => core.ContentChatView(
    projectId: _chat.projectId,
    worktreeId: _chat.worktreeId,
    chatId: _chat.id,
  );

  @override
  Future<ChatOutputPage> output(ChatOutputRef output, {int offset = 0}) async {
    final outcome = await _online(
      () => _service.output(
        chat: _address,
        toolUseId: output.toolUseId,
        output: core.OutputRefView(
          messageId: output.messageId,
          byteLength: output.byteLength,
          sha256: output.sha256,
          encoding: output.encoding,
        ),
        offset: offset,
      ),
    );
    return switch (outcome) {
      core.OutputOutcome_Page(:final text, :final nextOffset) => (
        text: text,
        nextOffset: nextOffset,
      ),
      core.OutputOutcome_Problem(:final problem) => throw _failed(problem),
    };
  }

  @override
  Uint8List? heldImage(ChatImageRef image) => _images[(_chat.key, image)];

  @override
  void forgetImage(ChatImageRef image) => _images.remove((_chat.key, image));

  @override
  Future<Uint8List> image(ChatImageRef image) =>
      _reads[image] ??= _readImage(image).whenComplete(() {
        unawaited(_reads.remove(image));
      });

  Future<Uint8List> _readImage(ChatImageRef image) async {
    final key = (_chat.key, image);
    if (_images[key] case final held?) return held;
    final outcome = await _online(
      () => _service.image(
        chat: _address,
        messageId: image.messageId,
        ordinal: image.ordinal,
      ),
    );
    switch (outcome) {
      case core.ImageOutcome_Problem(:final problem):
        throw _failed(problem);
      case core.ImageOutcome_Image(:final dataUrl):
        try {
          return _images[key] = UriData.parse(dataUrl).contentAsBytes();
        } on FormatException {
          throw const ChatContentException(ChatContentProblem.damaged);
        }
    }
  }

  @override
  List<ChatPart> agentSteps(String agentId) {
    final views = _chats.agentSteps(chatKey: _chat.key, agentId: agentId);
    if (_steps[agentId] case (
      final seen,
      final parts,
    ) when listEquals(seen, views)) {
      return parts;
    }
    final parts = List<ChatPart>.unmodifiable(views.map(_part));
    _steps[agentId] = (views, parts);
    return parts;
  }

  Future<T> _online<T>(Future<T> Function() read) async {
    try {
      return await read();
    } on core.CoreFailure {
      throw const ChatContentException(ChatContentProblem.offline);
    }
  }

  ChatContentException _failed(core.ContentProblem problem) =>
      ChatContentException(switch (problem) {
        core.ContentProblem.outdatedHost => ChatContentProblem.outdatedHost,
        core.ContentProblem.offline => ChatContentProblem.offline,
        core.ContentProblem.unavailable => ChatContentProblem.unavailable,
        core.ContentProblem.damaged => ChatContentProblem.damaged,
      });
}
