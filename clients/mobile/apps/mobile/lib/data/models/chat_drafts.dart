sealed class DraftTarget {
  const DraftTarget();

  String get key;

  @override
  bool operator ==(Object other) => other is DraftTarget && other.key == key;

  @override
  int get hashCode => key.hashCode;

  @override
  String toString() => 'DraftTarget($key)';
}

final class ComputerHomeDraftTarget extends DraftTarget {
  const ComputerHomeDraftTarget({
    required this.computerId,
    required this.contextId,
  });
  final String computerId, contextId;
  @override
  String get key =>
      'computer:home:${Uri.encodeComponent(computerId)}/${Uri.encodeComponent(contextId)}';
}

abstract interface class ChatDraftPort {
  String draftFor(DraftTarget target);

  void setDraft(DraftTarget target, String text);

  void moveDraft(DraftTarget from, DraftTarget to);

  Future<bool> flush();
}

final class InMemoryChatDraftStore implements ChatDraftPort {
  final _drafts = <DraftTarget, String>{};

  @override
  String draftFor(DraftTarget target) => _drafts[target] ?? '';

  @override
  void setDraft(DraftTarget target, String text) {
    if (text.isEmpty) {
      _drafts.remove(target);
    } else {
      _drafts[target] = text;
    }
  }

  @override
  void moveDraft(DraftTarget from, DraftTarget to) {
    if (from == to) return;
    if (_drafts.remove(from) case final text?) _drafts[to] = text;
  }

  @override
  Future<bool> flush() async => true;
}
