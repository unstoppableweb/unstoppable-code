import 'package:mobile/data/models/changed_file.dart';

class ChangedFileEntry {
  const ChangedFileEntry({required this.file, required this.fileName});

  final RemoteChangedFile file;

  final String fileName;
}

class ChangedFileDirectoryGroup {
  const ChangedFileDirectoryGroup({
    required this.repoId,
    required this.repoName,
    required this.directory,
    required this.files,
  });

  final String? repoId;
  final String? repoName;

  final String directory;
  final List<ChangedFileEntry> files;
}

class ChangedFilesSection {
  const ChangedFilesSection({
    required this.committed,
    required this.summary,
    required this.groups,
  });

  final bool committed;
  final ChangedFilesSummary summary;
  final List<ChangedFileDirectoryGroup> groups;
}

class ChangedFilesSummary {
  const ChangedFilesSummary({
    required this.fileCount,
    required this.insertions,
    required this.deletions,
  });

  final int fileCount;
  final int insertions;
  final int deletions;
}
