final class ComposerCommand {
  const ComposerCommand({
    required this.name,
    this.description = '',
    this.displayName,
    this.insertText,
    this.category,
    this.pluginName,
    this.memberName,
    this.unavailableReason,
    this.enableRef,
    this.entryId,
    this.requiresResolution = false,
    this._availableToEnable = false,
  });

  final String name;
  final String description;
  final String? displayName;

  final String? insertText;
  final String? category;

  final String? pluginName;

  final String? memberName;

  final String? unavailableReason;

  final Map<String, String>? enableRef;

  bool get needsEnable => enableRef != null;

  final String? entryId;

  final bool requiresResolution;

  final bool _availableToEnable;

  bool get availableToEnable => _availableToEnable || needsEnable;

  String insertion(String trigger) {
    final text = insertText;
    return text == null || text.isEmpty ? '$trigger$name ' : text;
  }
}
