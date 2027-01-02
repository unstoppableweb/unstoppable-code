library;

import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/chat/view_models/tool_call_display.dart';

typedef ChatNoticeCopy = ({
  CanopyGlyph glyph,
  String title,
  bool attention,
  String? message,
  String? code,
  List<String> details,
  bool folded,
});

typedef ChatNoticeTime = String Function(int epochMs);

const _hookLabels = {
  'worktree:precommit:failure': 'Pre-commit Failure',
  'pr:create': 'PR Created',
  'pr:reviews:new': 'New PR Review Submitted',
  'pr:reviews:new:has-comments': 'New PR Review With Inline Comments',
  'pr:merged': 'PR Merged',
  'pr:closed': 'PR Closed',
  'pr:update:comments': 'PR Comments Updated',
  'pr:update:labels': 'PR Labels Updated',
  'pr:checks:fail': 'PR Check Failed',
  'pr:checks:pass': 'PR Check Passed',
  'pr:checks:pass:all': 'All PR Checks Passed',
  'pr:checks:finished': 'PR Checks Finished',
  'pr:checks:finished:has-fail': 'PR Checks Finished With Failures',
  'pr:merge-conflicts': 'PR Merge Conflicts Detected',
  'pr:queue:entered': 'PR Entered Merge Queue',
  'pr:queue:removed': 'PR Removed From Merge Queue',
};

ChatNoticeCopy? chatNoticeCopy(
  Map<String, dynamic> data, {
  required ChatNoticeTime time,
}) {
  final at = switch (data['timestamp']) {
    final num ms => time(ms.toInt()),
    _ => null,
  };
  String? words(String key) => switch (data[key]) {
    final String value when value.trim().isNotEmpty => value.trim(),
    _ => null,
  };
  String dotted(List<String?> parts) => parts.nonNulls.join(' · ');
  final provider = switch (data['provider']) {
    'claude' => 'Claude',
    'codex' => 'Codex',
    _ => null,
  };

  switch (data['type']) {
    case 'hook_info':
      final trigger = words('triggerName') ?? '';
      final name =
          _hookLabels[trigger] ??
          prettifyToolName(trigger.replaceAll(':', ' '));
      final by = name.isEmpty ? 'a hook' : '$name hook';
      return _line(
        CanopyGlyph.circleInfo,
        'Chat initiated by $by${at == null ? '' : ' at $at'}',
      );
    case 'wake_boundary':
      final cause = data['peerMessage'] == true
          ? 'Message from another chat'
          : data['toolsLoaded'] == true
          ? 'Loaded tools'
          : data['scheduled'] == true
          ? 'Scheduled prompt'
          : data['event'] == true
          ? 'Background task reported'
          : 'Background task finished';
      return _line(
        CanopyGlyph.broadcast,
        dotted(['Woke up: $cause', words('taskLabel'), at]),
      );
    case 'automation_info':
      return _line(
        CanopyGlyph.calendarClock,
        dotted(['Started by ${words('activityName') ?? 'a schedule'}', at]),
      );
    case 'revert_info':
      final files = _length(data['files']);
      return _line(
        CanopyGlyph.history,
        dotted(['Rolled back $files ${files == 1 ? 'file' : 'files'}', at]),
      );
    case 'rebase_resolution_info':
      final context = data['kind'] == 'stash_pop_conflict'
          ? 'stash-pop conflicts'
          : 'rebase conflicts';
      final repo = words('repoName');
      return _line(
        CanopyGlyph.circleInfo,
        dotted([
          'Started to resolve $context${repo == null ? '' : ' in $repo'}',
          words('branchName'),
          at,
        ]),
      );
    case 'builtin_gh_chat_info':
      final workflow = switch (data['kind']) {
        'merge_conflict' => 'Merge conflict resolution',
        'review_comment_triage' => 'Review comment triage',
        'ci_check_fix' => 'CI check fix',
        'merge_queue' => 'Merge queue',
        _ => 'GitHub',
      };
      return _line(
        CanopyGlyph.circleInfo,
        dotted(['Started by $workflow', at]),
      );
    case 'session_restart_info':
      final started = provider == null
          ? 'A new session started'
          : '$provider started a new session';
      return _line(
        CanopyGlyph.arrowRotateClockwise,
        "$started${at == null ? '' : ' at $at'}"
        " · earlier messages aren't remembered",
      );
    case 'account_proxy_switch':
      final account = words('account') ?? 'another account';
      final previous = words('previousAccount');
      return _line(
        CanopyGlyph.arrowRotateRightLeft,
        previous == null
            ? 'Continued on $account.'
            : data['previousAtLimit'] == true
            ? '$previous reached its usage limit. Continued on $account.'
            : 'The account proxy moved this chat from $previous to $account.',
      );
    case 'live_share_presence':
      final text = words('text');
      return text == null
          ? null
          : _line(CanopyGlyph.peopleIdCard, dotted([text, at]));
    case 'compaction_info':
      final subject = switch (data['provider']) {
        'codex' => 'Codex compacted this session',
        'claude' when data['interfaceMode'] == 'claude-code' =>
          'Claude Code compacted this session',
        'claude' => 'Claude compacted this session',
        _ => 'Context compacted for this session',
      };
      return _line(
        CanopyGlyph.circleInfo,
        dotted([subject, at]),
        details: [?words('summary')],
      );
    case 'approval_resolution_info':
      final titles = _strings(data['titles']);
      final count = titles.length;
      final mode = _modeLabel(data['mode']);
      return _line(
        CanopyGlyph.shieldCheck,
        dotted([
          'Approved $count ${count == 1 ? 'request' : 'requests'}',
          if (mode != null)
            data['previousMode'] == null ? 'Under $mode' : 'Switched to $mode',
          at,
        ]),
        details: titles,
      );
    case 'claude_terminal_sync_warning':
      return _attention(
        "Couldn't sync from Claude Code",
        words('message') ??
            'This fork is still usable, but it may be missing the latest '
                'terminal output.',
      );
    case 'approval_safety_denied_info':
      const limit = 'This call cannot be approved from a prompt.';
      final (subject, message) = switch (data['reason']) {
        'force-push' => ('Force-push', limit),
        'destructive-delete' => ('Destructive delete', limit),
        'disk-write' => ('Disk write', limit),
        _ => ('Command', 'Its effect could not be checked. $limit'),
      };
      return _attention(
        '$subject blocked by a safety rule.',
        message,
        code: words('command'),
      );
    case 'claude_mods_skipped':
      final mods = [
        if (data['mods'] case final List<Object?> mods)
          for (final mod in mods)
            if (mod case {
              'pluginId': final String id,
              'reason': final String reason,
            })
              _skippedMod(id, reason),
      ];
      if (mods.isEmpty) return null;
      return _attention(
        mods.length == 1
            ? "1 Mod didn't load in this chat"
            : "${mods.length} Mods didn't load in this chat",
        'Changes apply from your next message.',
        details: mods,
      );
    default:
      return null;
  }
}

ChatNoticeCopy _line(
  CanopyGlyph glyph,
  String title, {
  List<String> details = const [],
}) => (
  glyph: glyph,
  title: title,
  attention: false,
  message: null,
  code: null,
  details: details,
  folded: details.isNotEmpty,
);

ChatNoticeCopy _attention(
  String title,
  String message, {
  String? code,
  List<String> details = const [],
}) => (
  glyph: CanopyGlyph.exclamationTriangle,
  title: title,
  attention: true,
  message: message,
  code: code,
  details: details,
  folded: false,
);

String _skippedMod(String id, String reason) {
  final at = id.lastIndexOf('@');
  final name = prettifyToolName(at > 0 ? id.substring(0, at) : id);
  final source = switch (at > 0 ? id.substring(at + 1) : null) {
    'skills-dir' => 'From your skills folder',
    'synced' => 'From your claude.ai account',
    'claude-session' => 'Written by Claude in this chat',
    _ => null,
  };
  final why = switch (reason) {
    'not-admitted' => 'Not allowed in Claude chats',
    'digest-changed' => 'Changed since you allowed it',
    'kill-switch' => 'Every Mod is turned off',
    'authority-unreadable' => "The app couldn't read its Mod settings",
    'install-list-unreadable' =>
      "Claude's list of installed plugins couldn't be read",
    _ => "The app couldn't read the plugin",
  };
  return [name, ?source, why].join(' · ');
}

String? _modeLabel(Object? mode) => switch (mode) {
  'ask' => 'Ask',
  'auto' => 'Accept edits',
  'full-access' => 'Full access',
  _ => null,
};

int _length(Object? value) => value is List ? value.length : 0;

List<String> _strings(Object? value) => [
  if (value is List)
    for (final entry in value)
      if (entry is String && entry.trim().isNotEmpty) entry.trim(),
];
