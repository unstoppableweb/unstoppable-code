import 'package:mobile/data/models/chat_message.dart';

abstract interface class DeviceChatQuestions {
  Stream<void> get updates;
  List<AskUserQuestionState> pendingFor(String chatId);
  Future<void> answer(
    String chatId,
    String requestId,
    List<AskUserQuestionAnswer> answers,
  );
  Future<void> dismiss(String chatId, String requestId);
}
