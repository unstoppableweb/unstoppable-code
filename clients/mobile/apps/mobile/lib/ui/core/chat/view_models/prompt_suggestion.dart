import 'package:flutter/services.dart';

/// Next prompt suggestions: after a completed turn, the computer predicts
/// the person's next message, and the empty composer offers it as its
/// placeholder. The core decides when a chat has one to offer; the composer
/// adds only its own state.

/// The suggestion the composer offers now, or null: one is offered only
/// while no send is waiting on this one.
String? offeredPromptSuggestion({
  required String? suggestion,
  required bool canSend,
  required bool sendPending,
}) => canSend && !sendPending ? suggestion : null;

/// Fills in an offered suggestion when a lone space is typed into the empty
/// draft, as Tab does on desktop: phones have no Tab key, and a leading
/// space has no other use in an empty draft. The caret lands at its end.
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
