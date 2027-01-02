import 'package:flutter/foundation.dart';

import 'chat_message.dart';

typedef ChatOutputPage = ({String text, int? nextOffset});

typedef ChatImageRef = ({String messageId, int ordinal});

enum ChatContentProblem { outdatedHost, offline, unavailable, damaged }

final class ChatContentException implements Exception {
  const ChatContentException(this.problem);

  final ChatContentProblem problem;
}

abstract interface class ChatContentSource {
  Listenable get changes;

  Future<ChatOutputPage> output(ChatOutputRef output, {int offset = 0});

  Uint8List? heldImage(ChatImageRef image);

  void forgetImage(ChatImageRef image);

  Future<Uint8List> image(ChatImageRef image);

  List<ChatPart> agentSteps(String agentId);
}
