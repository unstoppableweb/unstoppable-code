import 'models.dart';

abstract interface class DeviceChatDrafts {
  String draftFor(DeviceChatRef ref);

  void setDraft(DeviceChatRef ref, String text);

  void sent(DeviceChatRef ref, String text);
}
