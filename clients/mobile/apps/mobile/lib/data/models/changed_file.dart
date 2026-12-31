class RemoteChangedFile {
  const RemoteChangedFile({
    required this.filePath,
    required this.status,
    required this.committed,
    this.repoId,
    this.repoName,
    this.revision,
    this.insertions,
    this.deletions,
  });

  final int? insertions;
  final int? deletions;

  final String filePath;

  final String status;

  final String? repoId;
  final String? repoName;

  final String? revision;

  final bool committed;
}
