import 'package:mobile/ui/core/navigation/home_recent_chats.dart';

const int homeNeedsYouCardsShown = 2;

typedef HomeRecentSummary = ({
  List<HomeRecentChat> needsYou,

  List<HomeRecentChat> recent,

  int needsYouCount,

  int unreadCount,
});

HomeRecentSummary summarizeHomeRecents(
  List<HomeRecentChat> chats, {
  int cardsShown = homeNeedsYouCardsShown,
}) {
  final waiting = [
    for (final chat in chats)
      if (chat.attention == RecentChatAttention.awaitingAnswer) chat,
  ];
  final cards = waiting.take(cardsShown).toList();
  final carded = {for (final chat in cards) chat.key};
  return (
    needsYou: cards,
    recent: [
      for (final chat in chats)
        if (!carded.contains(chat.key)) chat,
    ].take(homeRecentChatsShown).toList(),
    needsYouCount: waiting.length,
    unreadCount: chats
        .where((chat) => chat.attention == RecentChatAttention.unread)
        .length,
  );
}
