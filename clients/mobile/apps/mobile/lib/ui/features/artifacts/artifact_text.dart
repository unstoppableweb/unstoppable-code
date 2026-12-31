import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/ui/core/format.dart';

String artifactKindText(SharedArtifact artifact) => switch (artifact.kind) {
  SharedArtifactKind.html => 'Web page',
  SharedArtifactKind.markdown => 'Markdown',
  SharedArtifactKind.image => 'Image',
  SharedArtifactKind.pdf => 'PDF',
  SharedArtifactKind.live => 'Live app',
  SharedArtifactKind.site => switch (artifact.revision?.pageCount) {
    null => 'Site',
    1 => 'Site, 1 page',
    final pages => 'Site, $pages pages',
  },
};

String artifactAudienceText(SharedArtifact artifact) => artifact.public
    ? 'Public'
    : switch (artifact.scope) {
        SharedArtifactScope.private => 'Private',
        SharedArtifactScope.team => artifact.ownerName ?? 'Team',
        SharedArtifactScope.organization =>
          artifact.ownerName ?? 'Organization',
      };

String artifactUpdatedText(DateTime updatedAt, {required DateTime now}) {
  final age = now.difference(updatedAt);
  if (age.inHours < 24) {
    return 'Updated ${formatRelativeDate(updatedAt, now: now)}';
  }
  if (age.inDays < 2) return 'Updated yesterday';
  if (age.inDays < 7) return 'Updated ${age.inDays}d ago';
  final local = updatedAt.toLocal();
  final months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
  final day = '${months[local.month - 1]} ${local.day}';
  return local.year == now.toLocal().year
      ? 'Updated $day'
      : 'Updated $day, ${local.year}';
}

({String title, String? message}) artifactProblemText(
  SharedArtifactProblem problem,
) => switch (problem) {
  SharedArtifactProblem.offline => (
    title: "You're offline",
    message: 'Check your connection and try again.',
  ),
  SharedArtifactProblem.signedOut => (
    title: "Couldn't check your account",
    message: 'Log in again to see your artifacts.',
  ),
  SharedArtifactProblem.noAccess => (
    title: "You don't have access to this artifact",
    message:
        'It may have been removed. Ask the person who shared it for access.',
  ),
  SharedArtifactProblem.turnedOff => (
    title: "Artifacts aren't available right now",
    message: null,
  ),
  SharedArtifactProblem.changed => (
    title: 'This artifact changed while it was loading',
    message: 'Try again to see the latest version.',
  ),
  SharedArtifactProblem.tooLarge => (
    title: 'This artifact is too large to show here',
    message: 'You can open it in your browser.',
  ),
  SharedArtifactProblem.failed => (
    title: "Couldn't load this artifact",
    message: null,
  ),
};
