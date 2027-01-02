import 'package:mobile/data/models/chat_content.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/chat_visual.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/ui/core/chat/view_models/transcript_projection.dart';

typedef ComputerTranscript = ({
  List<ChatMessage> messages,
  List<TranscriptRow> rows,
});

abstract interface class ComputerChatFeed {
  List<ChatMessage> get messages;

  ComputerTranscript? cachedTranscript(String chatKey);

  bool isSavedTranscript(String chatKey);

  void toggleTurn(String key);

  List<TranscriptRow> project({Set<String> footerTurns = const {}});
  ChatVisualSource get visuals;

  ChatContentSource content(DeviceChatRef chat);

  void showVisuals(bool shown);
  void dispose();
}
