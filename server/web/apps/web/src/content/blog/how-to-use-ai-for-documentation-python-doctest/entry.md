---
title: 'How to Use AI for Documentation: Run a Python Docstring in 2026'
seoTitle: 'How to Use AI for Documentation With Python doctest'
description: 'How to use AI for documentation when a Python function has a surprising return value. Run its docstring with doctest and see exactly which example is wrong.'
date: 2026-12-09
author: aaron-quirk
tags: [developer-tools, education]
keywords:
  [
    'how to use ai for documentation',
    'python doctest',
    'test python docstrings',
  ]
heroImage: /blog/how-to-use-ai-for-documentation-python-doctest/cover.webp
draft: false
---

**Ask your AI assistant to write a Python docstring with runnable examples, then run those examples with doctest. Include an input that makes the function’s name a poor guide to what it returns.**

## Short answer

Take a function called `tag_value`. It reads the part of a label after the first colon, so it's easy to guess what happens with `'team:blue'`. What would you expect back from `'team'`? Someone writing a docstring could reasonably guess that a bare label stands for itself. The implementation below returns an empty string.

| Input label        | Actual return value | What the example teaches                  |
| ------------------ | ------------------- | ----------------------------------------- |
| `'team:blue'`      | `'blue'`            | The prefix is removed                     |
| `'team:blue:west'` | `'blue:west'`       | Only the first colon separates the prefix |
| `'team'`           | `''`                | A missing colon leaves no value           |

![Three labels and their returned values](/blog/how-to-use-ai-for-documentation-python-doctest/labels.webp)

## Give the assistant one function

Save this function in a file called `labels.py`. Python's `partition` method splits a string into the part before a separator, the separator itself and the rest of the string. Index 2 selects that last part. When the separator is missing, the last part is empty.

```python
def tag_value(label):

    return label.partition(':')[2]
```

Try this prompt with the file open: “Add a docstring to tag_value. Show what happens with 'team:blue', 'team:blue:west' and 'team'. Write each example as a Python interactive session so I can run doctest. Leave the function body alone.”

That last sentence matters. If a tool changes the return expression while it writes the docs, you could end up with an example that passes because the tool quietly changed what callers get back. For this exercise the only addition should be a string immediately below the function definition.

## Make the examples executable

Here is a complete version of `labels.py`. Replace the first snippet with this one if you'd like to try the check before handing the prompt to an assistant.

```python
def tag_value(label):

    """Return the text after the first colon, or an empty string if absent.

    >>> tag_value('team:blue')
    'blue'

    >>> tag_value('team:blue:west')
    'blue:west'

    >>> tag_value('team')
    ''

    """

    return label.partition(':')[2]
```

At the start of each example, the three angle brackets mark what you'd type at a Python prompt. The line immediately below shows what Python should display. Keep the quotes around the expected strings. Why? Because a Python prompt displays an empty string as two quotes, while printing that same string would leave a blank line.

From the directory containing the file, run `python3 -m doctest -v labels.py`. The verbose output shows each call alongside its expected answer. Near the bottom you should see three tests passed. Check the count: a clean exit with zero examples would tell you very little about the documentation.

![The three example calls and a passing test count](/blog/how-to-use-ai-for-documentation-python-doctest/count.webp)

## Read a failure before accepting the draft

Change just the expected answer beneath `tag_value('team')` from `''` to `'team'`. Run the command again. The failure report identifies the call and prints the expected value above the one Python actually produced. The other two examples still pass.

That gives you a much better review question than “does the paragraph sound right?” If the current behavior is intentional, restore the empty string in the docstring. If a bare label really should stand for itself, that's a change to the function's contract. Discuss it with whoever uses the function before changing the implementation to make a documentation example pass.

![A failed example expects team but receives an empty string](/blog/how-to-use-ai-for-documentation-python-doctest/failure.webp)

There's a limit worth seeing firsthand. Leave the three examples correct and change the opening sentence to say “Return the text after the last colon.” The tests still pass. Read the sentence next to the second example: splitting at the last colon would give you only 'west'. Restore “first colon” before saving. The examples can expose a misleading sentence to a reviewer, even when the test runner has no way to flag the sentence itself.

## Review the documentation change in your editor

If you're using Unstoppable Code to run a coding assistant, open its worktree in your editor. A worktree is a separate working copy of the repository where the assistant made its edits. Compare labels.py with the version you started with. If the return expression changed, set that edit aside and run the docstring against the original function before accepting the documentation.

## Frequently Asked Questions

**Does doctest need a separate test file?**

For this example, everything lives in the function's docstring. Keep the command in your project’s test instructions so the next person editing the helper can run it too.

**Which example should I ask an assistant to write first?**

Pick two inputs that distinguish plausible interpretations of the function. A single colon gives the same answer whether you split at the first or last colon. The second colon makes that choice visible. For a similar exercise with a numeric boundary, see how to test a one-cent difference.

**How do I check instructions outside the Python prompt?**

For a shell command that installs a package or creates a file, try the README quickstart check. A fresh directory will reveal a missing setup step that an example inside your module can easily conceal.

## Sources

- [Python documentation, doctest](https://docs.python.org/3/library/doctest.html), accessed December 9, 2026.
- [String methods, str.partition](https://docs.python.org/3/library/stdtypes.html#str.partition), accessed December 9, 2026.
- [Documentation strings in the Python tutorial](https://docs.python.org/3/tutorial/controlflow.html#documentation-strings), accessed December 9, 2026.
