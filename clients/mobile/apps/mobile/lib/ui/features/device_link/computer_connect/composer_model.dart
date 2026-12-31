import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:flutter/foundation.dart';
import '../chats_view_model.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/chats/settings_catalog.dart';
import 'package:mobile/device_link/chats/state.dart';
import 'package:mobile/ui/core/chat/view_models/composer_menu_controller.dart';
import 'package:mobile/ui/core/chat/view_models/composer_plugins_controller.dart';

typedef ComputerSettingsFailure = ({
  String message,
  bool reported,
  bool modelChange,
});

abstract interface class ComputerComposerSources implements Listenable {
  ({ComposerCommandSource commands, ComposerPluginsSource plugins})? current();
  void dispose();
}

abstract interface class ComputerChatComposer {
  DeviceChatSettingsCatalog get settings;

  String? get catalogError;

  void sync(DeviceChatState? state, {required bool online});

  Future<void> load();

  void invalidate();

  ComputerSettingsFailure? get failure;
  bool get saving;
  bool get refreshing;

  Future<bool> change(DeviceChatRef ref, core.SettingsPick pick);

  void invalidatePicks();

  void syncPicks();

  core.ControlsView? get controls;

  List<AskUserQuestionState> pendingQuestions(DeviceChatState? state);

  Future<void> answer(
    DeviceChatRef ref,
    String requestId,
    List<AskUserQuestionAnswer> answers,
  );
  Future<void> dismiss(DeviceChatRef ref, String requestId);

  Future<bool> fork(DeviceChatRef source, String atMessageId);

  ComputerComposerSources createSources(DeviceChatsViewModel model);
  void dispose();
}
