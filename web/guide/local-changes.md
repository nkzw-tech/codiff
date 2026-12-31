---
description: Review uncommitted changes, commits, branches and ranges, then comment, edit and commit.
---

# Local Changes

Review uncommitted work, a commit or a whole branch before anyone else sees it.

## Choose what to review

```bash
codiff                   # Uncommitted changes
codiff ~/code/project    # Uncommitted changes in another repository
codiff HEAD              # The latest commit
codiff a1b2c3d           # Any commit
codiff main              # The current branch compared with main
codiff a1b2c3d..e4f5a6b  # The difference between two commits
```

Comparing with a branch includes your uncommitted changes.

To switch to another commit, open the **History** tab, or press <kbd>Shift</kbd> + <kbd>H</kbd> in the terminal. When files change on disk, Codiff tells you and offers to refresh the review.

## Move through the diff

| Action                            | Desktop app and browser panel        | Terminal                                       |
| --------------------------------- | ------------------------------------ | ---------------------------------------------- |
| Go to the next or previous change | <kbd>J</kbd> / <kbd>K</kbd>          | <kbd>Shift</kbd> + <kbd>J</kbd> / <kbd>K</kbd> |
| Mark the file as viewed           | <kbd>V</kbd>                         | <kbd>v</kbd>                                   |
| Search in the diff                | <kbd>Cmd/Ctrl</kbd> + <kbd>F</kbd>   | <kbd>/</kbd>                                   |
| Show all shortcuts                | Hold <kbd>Shift</kbd> + <kbd>?</kbd> | <kbd>?</kbd>                                   |

The desktop app and the browser panel also help you find your way through larger changes:

- Press <kbd>V</kbd> and then <kbd>J</kbd> to go to the next file you have not viewed.
- Press <kbd>Cmd/Ctrl</kbd> + <kbd>P</kbd> to filter files and <kbd>Cmd/Ctrl</kbd> + <kbd>K</kbd> to open the command bar.
- Files are grouped into production code, tests and everything else. To sort by path as the terminal does, change the file order beside the file filter.

### Go to a definition

In the desktop app, hold <kbd>Cmd</kbd>, or <kbd>Ctrl</kbd> on Linux and Windows, and click a function, type or variable. Codiff lists where it is probably defined. Choose a result to go there in the diff. If the file is not part of the change, it opens in your [editor](./configuration#editor).

## Comment and ask questions

In the desktop app and the browser panel, click the button beside a line to write a comment, or drag to select several lines. In the terminal, move to a line and press <kbd>c</kbd>.

To ask your [agent](./agents) about the code, write a comment and click **Ask** on it. In the terminal, press <kbd>a</kbd> on a line. The answer appears in the diff and only you can see it.

When you are done, take your comments to your agent as Markdown, with the file, the line and the code around it:

- **Desktop app:** click the copy button in the top right.
- **Browser panel:** click the copy button, or [send the comments](./web-panel#send-feedback) to the conversation.
- **Terminal:** press <kbd>m</kbd> to close the review and print them.

## Edit a file

In the desktop app, you can edit uncommitted changes without leaving the diff. Press <kbd>Cmd/Ctrl</kbd> + <kbd>E</kbd> to edit the selected file and <kbd>Cmd/Ctrl</kbd> + <kbd>S</kbd> to save it.

To open the file in your [editor](./configuration#editor) instead, press <kbd>Cmd/Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>O</kbd>.

## Commit

You can commit from the desktop app:

1. Click **Commit** in the top right.
2. Select the files to include and write a message.
3. Click **Commit**, or press <kbd>Cmd/Ctrl</kbd> + <kbd>Enter</kbd>.

**Amend Previous Commit** adds the selected files to your latest commit and lets you edit its message. To change only the message, deselect every file.
