---
description: Default keys for the desktop app and the terminal and how to change them.
---

# Keyboard Shortcuts

## Desktop app and browser panel

These are the defaults. <kbd>Cmd/Ctrl</kbd> is <kbd>Cmd</kbd> on macOS and <kbd>Ctrl</kbd> on Linux and Windows. Shortcuts with a single letter work while you are not typing.

The browser panel does not have the Inbox or file editing, so `switchToInbox`, `switchToReview`, `openFile`, `editFile` and `doneEditing` work only in the desktop app.

### Navigation

| Shortcut                                              | Action                                                | Name             |
| ----------------------------------------------------- | ----------------------------------------------------- | ---------------- |
| <kbd>Cmd/Ctrl</kbd> + <kbd>K</kbd>                    | Open the command bar                                  | `commandBar`     |
| <kbd>Cmd/Ctrl</kbd> + <kbd>P</kbd>                    | Filter files                                          | `fileFilter`     |
| <kbd>Ctrl</kbd> + <kbd>Down</kbd> or <kbd>J</kbd>     | Next change or comment, or next step in a walkthrough | `nextHunk`       |
| <kbd>Ctrl</kbd> + <kbd>Up</kbd> or <kbd>K</kbd>       | Previous change or comment, or previous step          | `prevHunk`       |
| <kbd>V</kbd>                                          | Mark the file or step as viewed                       | `toggleViewed`   |
| <kbd>Cmd/Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>B</kbd> | Show or hide the sidebar                              | `toggleSidebar`  |
| <kbd>Alt</kbd> + <kbd>Z</kbd>                         | Wrap long lines                                       | `toggleWordWrap` |
| <kbd>Cmd/Ctrl</kbd> + <kbd>1</kbd>                    | Go to the Inbox                                       | `switchToInbox`  |
| <kbd>Cmd/Ctrl</kbd> + <kbd>2</kbd>                    | Go to the review                                      | `switchToReview` |
| <kbd>Shift</kbd> + <kbd>?</kbd>                       | Hold to show the shortcuts                            | `shortcutsHelp`  |

### Files

| Shortcut                                              | Action                       | Name          |
| ----------------------------------------------------- | ---------------------------- | ------------- |
| <kbd>Cmd/Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>O</kbd> | Open the file in your editor | `openFile`    |
| <kbd>Cmd/Ctrl</kbd> + <kbd>E</kbd>                    | Edit the file in the diff    | `editFile`    |
| <kbd>Cmd/Ctrl</kbd> + <kbd>S</kbd>                    | Save and stop editing        | `doneEditing` |

### Search

| Shortcut                            | Action             | Name              |
| ----------------------------------- | ------------------ | ----------------- |
| <kbd>Cmd/Ctrl</kbd> + <kbd>F</kbd>  | Search in the diff | `diffSearch`      |
| <kbd>Enter</kbd>                    | Next match         | `nextSearchMatch` |
| <kbd>Shift</kbd> + <kbd>Enter</kbd> | Previous match     | `prevSearchMatch` |
| <kbd>Esc</kbd>                      | Close the search   | `closeSearch`     |

### Comments

| Shortcut                                                | Action                       | Name             |
| ------------------------------------------------------- | ---------------------------- | ---------------- |
| <kbd>Cmd/Ctrl</kbd> + <kbd>Enter</kbd>                  | Submit the comment or review | `submitComment`  |
| <kbd>Cmd/Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Enter</kbd> | Ask the agent                | `askAgent`       |
| <kbd>Esc</kbd>                                          | Discard the comment          | `discardComment` |

### Change a shortcut

In the desktop app, open **Settings → Shortcuts**, click a shortcut, press the new keys and click the check mark.

You can also set it by name in the [configuration file](./configuration). `Mod` means <kbd>Cmd</kbd> on macOS and <kbd>Ctrl</kbd> elsewhere:

```jsonc
{
  "keymap": {
    "commandBar": "Mod+Shift+k",
    "nextHunk": ["Ctrl+ArrowDown", "n"],
  },
}
```

Only `nextHunk` and `prevHunk` accept more than one shortcut.

## Terminal

Upper-case letters need <kbd>Shift</kbd>.

### Move around

| Key                                                 | Action                                  | Name             |
| --------------------------------------------------- | --------------------------------------- | ---------------- |
| <kbd>j</kbd> or <kbd>Down</kbd>                     | Move down, or select the next file      | `move_down`      |
| <kbd>k</kbd> or <kbd>Up</kbd>                       | Move up, or select the previous file    | `move_up`        |
| <kbd>h</kbd> or <kbd>Left</kbd>                     | Scroll the code left                    | `scroll_left`    |
| <kbd>l</kbd> or <kbd>Right</kbd>                    | Scroll the code right                   | `scroll_right`   |
| <kbd>Ctrl</kbd> + <kbd>d</kbd>                      | Scroll half a page down                 | `half_page_down` |
| <kbd>Ctrl</kbd> + <kbd>u</kbd>                      | Scroll half a page up                   | `half_page_up`   |
| <kbd>Page Down</kbd>                                | Scroll a page down                      | `page_down`      |
| <kbd>Page Up</kbd>                                  | Scroll a page up                        | `page_up`        |
| <kbd>g</kbd> or <kbd>Home</kbd>                     | Jump to the top                         | `top`            |
| <kbd>G</kbd> or <kbd>End</kbd>                      | Jump to the bottom                      | `bottom`         |
| <kbd>n</kbd>                                        | Next file, or stop in a walkthrough     | `next_file`      |
| <kbd>p</kbd>                                        | Previous file, or stop in a walkthrough | `previous_file`  |
| <kbd>J</kbd> or <kbd>]</kbd>                        | Next hunk                               | `next_hunk`      |
| <kbd>K</kbd> or <kbd>[</kbd>                        | Previous hunk                           | `previous_hunk`  |
| <kbd>/</kbd>                                        | Find text in the diffs                  | `search_diffs`   |
| <kbd>Tab</kbd> or <kbd>Shift</kbd> + <kbd>Tab</kbd> | Move between files and diff             | `toggle_focus`   |
| <kbd>o</kbd>                                        | Move the cursor to the other side       | `switch_side`    |

### Review

| Key          | Action                                   | Name                 |
| ------------ | ---------------------------------------- | -------------------- |
| <kbd>v</kbd> | Mark the selected file or stop as viewed | `toggle_viewed`      |
| <kbd>c</kbd> | Comment on the cursor's line             | `comment`            |
| <kbd>a</kbd> | Ask the agent about the cursor's line    | `ask`                |
| <kbd>d</kbd> | Delete the draft or answer               | `delete_comment`     |
| <kbd>m</kbd> | Send the comments to an agent            | `send_comments`      |
| <kbd>C</kbd> | Post one PR comment immediately          | `post_comment`       |
| <kbd>S</kbd> | Submit a review of the pull request      | `submit_review`      |
| <kbd>M</kbd> | Inspect checks and merge a pull request  | `merge_pull_request` |

### Change the view

| Key          | Action                              | Name                |
| ------------ | ----------------------------------- | ------------------- |
| <kbd>w</kbd> | Switch between tree and walkthrough | `open_walkthrough`  |
| <kbd>H</kbd> | Browse repository history           | `history`           |
| <kbd>P</kbd> | Browse open GitHub pull requests    | `pull_requests`     |
| <kbd>I</kbd> | Open the Inbox                      | `open_inbox`        |
| <kbd>s</kbd> | Switch split and unified            | `toggle_diff_style` |
| <kbd>z</kbd> | Collapse or expand the file or card | `toggle_collapse`   |
| <kbd>b</kbd> | Show or hide the sidebar            | `toggle_sidebar`    |
| <kbd>r</kbd> | Read the changes again              | `refresh`           |
| <kbd>?</kbd> | Show this help                      | `help`              |
| <kbd>q</kbd> | Quit                                | `quit`              |

### Change a key

Set keys by name under `terminal.keys` in the [configuration file](./configuration):

```jsonc
{
  "terminal": {
    "keys": {
      "next_file": ["n", "ctrl+n"],
      "toggle_sidebar": "",
    },
  },
}
```

A new value replaces all default keys of that action, and an empty string turns them off. To use a symbol that needs <kbd>Shift</kbd>, write the symbol itself, such as `?`.

### In the Inbox

| Key                         | Action                                         |
| --------------------------- | ---------------------------------------------- |
| <kbd>j</kbd> / <kbd>k</kbd> | Select a pull request                          |
| <kbd>Enter</kbd>            | Open the review                                |
| <kbd>/</kbd>                | Filter                                         |
| <kbd>a</kbd>                | Switch between active and all                  |
| <kbd>S</kbd>                | Review                                         |
| <kbd>M</kbd>                | See the checks and merge                       |
| <kbd>d</kbd>                | Discuss with your agent                        |
| <kbd>z</kbd>                | Snooze                                         |
| <kbd>x</kbd> / <kbd>u</kbd> | Remove or restore                              |
| <kbd>n</kbd>                | Switch between pull requests and notifications |
| <kbd>b</kbd>                | Show the repositories                          |
| <kbd>+</kbd> / <kbd>-</kbd> | Follow or stop following a repository          |
| <kbd>r</kbd>                | Sync now                                       |
| <kbd>?</kbd>                | Show all keys                                  |

These keys cannot be changed.
