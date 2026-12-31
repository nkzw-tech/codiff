---
description: Review changes, send comments and use Codiff in Rex with codiff --tui.
---

# In the Terminal

`codiff --tui` opens a review in your terminal. It shares your comments, viewed files and walkthroughs with the desktop app.

<img loading="lazy" class="light-only" alt="A split diff in the Codiff terminal interface" src="@assets/codiff-tui-light.webp">
<img loading="lazy" class="dark-only" alt="A split diff in the Codiff terminal interface" src="@assets/codiff-tui-dark.webp">

## Open a review

Add `--tui` or `-t` to the commands you already know:

```bash
codiff -t              # Uncommitted changes
codiff -t main         # The current branch compared with main
codiff -t pr 75        # A GitHub pull request
codiff -t -w HEAD      # A walkthrough of the latest commit
codiff -t -i           # The Inbox
```

To make `codiff` always open the terminal, set [`interface`](./configuration#general) to `tui`. You can still open the desktop app with `codiff --app`.

## The most useful keys

| Key                         | Action                                     |
| --------------------------- | ------------------------------------------ |
| <kbd>j</kbd> / <kbd>k</kbd> | Move down or up                            |
| <kbd>J</kbd> / <kbd>K</kbd> | Next or previous change                    |
| <kbd>n</kbd> / <kbd>p</kbd> | Next or previous file                      |
| <kbd>Tab</kbd>              | Switch between the files and the diff      |
| <kbd>v</kbd>                | Mark the file as viewed                    |
| <kbd>c</kbd>                | Write a comment                            |
| <kbd>a</kbd>                | Ask the agent about a line                 |
| <kbd>w</kbd>                | Switch between the files and a walkthrough |
| <kbd>H</kbd> / <kbd>P</kbd> | Browse the history or open pull requests   |
| <kbd>I</kbd>                | Open the Inbox                             |
| <kbd>?</kbd>                | Show all keys                              |
| <kbd>q</kbd>                | Quit                                       |

Every key can be changed. See [Keyboard Shortcuts](./shortcuts#terminal).

## Send comments

In a local review, press <kbd>m</kbd>. Codiff closes and prints your comments as Markdown, ready to copy or pipe to another tool.

For GitHub pull requests, see [Write a review](./pull-requests#write-a-review).

## Use Codiff in Rex

[Rex](https://www.superlogical.com/rex) is a terminal with panes. Codiff can open beside the agent you are working with:

```bash
codiff setup rex
```

Press <kbd>Shift</kbd> + <kbd>Cmd</kbd> + <kbd>R</kbd> to choose what to review and press it again to close the pane. In Rex, <kbd>m</kbd> pastes the comments into the agent's terminal instead of printing them.

Your settings are in `codiff.lua`, beside Rex's `init.lua`. There you can change the key and where the pane opens. Run `codiff setup rex --remove` to undo the setup.
