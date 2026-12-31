import 'package:flutter/services.dart';

String? offeredPromptSuggestion({
  required String? suggestion,
  required bool canSend,
  required bool sendPending,
}) => canSend && !sendPending ? suggestion : null;

final class PromptSuggestionFormatter extends TextInputFormatter {
  PromptSuggestionFormatter(this.suggestion);

  final String suggestion;

  @override
  TextEditingValue formatEditUpdate(
    TextEditingValue oldValue,
    TextEditingValue newValue,
  ) {
    if (oldValue.text.isNotEmpty || newValue.text != ' ') return newValue;
    return TextEditingValue(
      text: suggestion,
      selection: TextSelection.collapsed(offset: suggestion.length),
    );
  }
}
