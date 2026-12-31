import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

extension ChatTabsSheetDriver on WidgetTester {
  static const Duration _sheetAnimation = Duration(milliseconds: 400);

  Future<void> openTabsSheet() async {
    await pump(_sheetAnimation);
    await tap(find.byKey(const ValueKey('chat-tabs-fab')));
    await pump();
    await pump(_sheetAnimation);
  }

  Future<void> settleSheetDismiss() => pump();

  Future<void> finishSheetDismiss() async {
    await pump();
    await pump(_sheetAnimation);
  }

  Future<void> selectTabFromSheet(String title) async {
    await openTabsSheet();
    await tap(
      find.descendant(of: find.byType(BottomSheet), matching: find.text(title)),
    );
    await settleSheetDismiss();
  }

  Future<void> startNewChatFromSheet() async {
    await openTabsSheet();
    await tap(find.byKey(const ValueKey('new-chat-button')));
    await settleSheetDismiss();
  }

  Future<void> closeTabFromSheet(String chatId) async {
    await openTabsSheet();
    await tap(find.byKey(ValueKey('chat-tab-close-$chatId')));
    await settleSheetDismiss();
  }

  Future<void> dismissTabsSheet() async {
    Navigator.of(element(find.byKey(const ValueKey('new-chat-button')))).pop();
    await finishSheetDismiss();
  }
}
