abstract interface class ChatTabItem {
  String get chatId;
  String get displayTitle;
}

abstract interface class ChatFileTabItem {
  String get fileTabId;
  String get displayTitle;

  String? get displayFolder;
}
