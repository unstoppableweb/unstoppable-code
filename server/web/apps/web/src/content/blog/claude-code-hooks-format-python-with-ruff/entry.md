---
title: 'Claude Code Hooks: Format One Python File With Ruff (2026)'
seoTitle: 'Claude Code Hooks: Format One Python File With Ruff'
description: 'Claude Code hooks can run Ruff after an edit. Try a two-file test that shows exactly which Python file gets formatted and which one stays untouched.'
date: 2026-12-07
author: aaron-quirk
tags: [developer-tools, education]
keywords: ['claude code hooks', 'ruff format', 'format Python after edit']
heroImage: /blog/claude-code-hooks-format-python-with-ruff/cover.webp
draft: false
---

**Use a PostToolUse hook to run Ruff on the Python file Claude Code just edited. Pass the file path from the tool event so an edit to one function leaves the rest of your working tree alone.**

## The Short Answer

| What happened?                          | What the hook does   |
| --------------------------------------- | -------------------- |
| Claude Code edited an existing .py file | Formats that file    |
| Claude Code wrote a new .py file        | Formats the new file |
| Claude Code edited a Markdown file      | Skips it             |
| Someone saved a file in another editor  | Receives no event    |

## Start with a file you want left alone

Suppose you're changing a tax calculation in a Python project. A colleague has an unfinished edit in a second file. Running `ruff format .` from the project root could reformat both files, leaving the reviewer to work out which changes belong to the tax calculation. A single filename gives Ruff a much smaller job.

Try it in a scratch Git repository first. You'll need Python 3 and the Ruff command available in the environment that launches Claude Code. Run `ruff --version` there. If you're new to the agent itself, the [Claude Code setup guide](/blog/categories/education/article/how-to-use-claude-code) walks through the first session.

Put `rate=0.05` in a file named `tax.py`. In a second file called `scratch.py`, write `labels=["mine","yours"]`. Leave them cramped. That second file gives you a visible answer to a question that's otherwise easy to overlook. Anything else changed?

![Two Python files before the edit](/blog/claude-code-hooks-format-python-with-ruff/before.webp)

## Connect the edit event to a formatter

A hook runs a command when a matching event occurs. Claude Code's PostToolUse event happens after a tool call succeeds, so the edited file is already on disk when Ruff opens it. The matcher below listens for the Edit and Write tools. A command that happens to change a file through Bash takes a different route and won't trigger this matcher.

Save this in `.claude/settings.json` in the scratch repository. If you already have project settings, add the hook to the existing configuration and preserve the other entries.

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "^(Edit|Write)$",

        "hooks": [
          {
            "type": "command",

            "command": "python3 \"$CLAUDE_PROJECT_DIR/.claude/format_python.py\""
          }
        ]
      }
    ]
  }
}
```

Put the following script in `.claude/format_python.py`. The command in the settings uses shell syntax for macOS or Linux. Start a fresh Claude Code session from the repository root after saving both files and review the hook in `/hooks`.

```python
import json

import os

from pathlib import Path

import subprocess

import sys

root = Path(os.environ["CLAUDE_PROJECT_DIR"]).resolve()

event = json.load(sys.stdin)

path = Path(event["tool_input"]["file_path"]).resolve()

if path.suffix == ".py" and root in path.parents and path.is_file():

    subprocess.run(["ruff", "format", "--force-exclude", "--", str(path)], check=True)
```

Claude Code supplies the event as JSON on standard input. The script reads the filename from that event and resolves it before checking that it belongs to this project. Ruff gets one path as a separate argument, so a directory name containing a space works too. The extra `--force-exclude` tells Ruff to honor the project's exclusions even for a file passed by name. That's handy if the repository contains generated Python files.

## Check both sides of one edit

Ask Claude Code to use Edit to change the rate in `tax.py` from 0.05 to 0.06 and leave the surrounding spacing as written. With Ruff's default settings, the saved line should read `rate = 0.06`. Open the scratch file too. Its original cramped line should still be there.

![Changed tax rate and untouched scratch file](/blog/claude-code-hooks-format-python-with-ruff/after.webp)

For a second check, run the commands below separately. The first should exit successfully. If the second command reports that it would reformat the scratch file, you have evidence that the edit hook left a second, visibly unformatted file exactly as it found it. Neither writes.

```sh
ruff format --check tax.py

ruff format --check scratch.py
```

If both checks pass, look at the scratch file before drawing a conclusion. An editor that automatically formats files on save can quietly remove the evidence you planted before Claude Code even gets a chance to make the change. Recreate the unformatted line with a plain shell redirect in your scratch repository and repeat the experiment. If neither passes, check whether Claude actually used Edit or Write and whether the running session can find Ruff.

![Two check commands with different expected results](/blog/claude-code-hooks-format-python-with-ruff/checks.webp)

## Keep the repository check

If you're trying this in Unstoppable Code, you can [open the worktree in your editor](https://unstoppable.ai/support/projects-and-repos/open-a-worktree-in-your-editor) and inspect the same files on disk that the agent changed during the session. The repository can still receive changes through another editor or a script. Use `ruff format --check .` in continuous integration when you want a shared formatting check on the repository. A failing check points to a file that needs attention without rewriting somebody's branch. The [Claude Code habits guide](/blog/categories/developer-tools/article/claude-code-tips) covers how to give the agent a separate check for the behavior you're changing. A perfectly formatted tax rate can still be the wrong rate.

## Frequently Asked Questions

**Will Ruff fix unused imports here?** The hook calls the formatter. Ruff's lint checks use a separate command, ruff check.

**Will the hook format a notebook?** The script accepts filenames ending in .py. It skips notebooks and Python stub files.

**What happens if a file is excluded?** Ruff respects its configured exclusions because the script passes the force-exclude flag. Pick an ordinary source file when testing the hook for the first time.

## Sources

- [Anthropic, Claude Code hooks reference](https://code.claude.com/docs/en/hooks), accessed December 7, 2026.
- [Astral, The Ruff Formatter](https://docs.astral.sh/ruff/formatter/), accessed December 7, 2026.
- [Astral, Configuring Ruff](https://docs.astral.sh/ruff/configuration/), accessed December 7, 2026.
