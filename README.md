# Codiff

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./web/public/icon-dark.svg" />
    <img alt="Codiff icon" src="./web/src/assets/icon.webp" width="76" height="76" />
  </picture>
</p>

<p align="center">
  Review local changes and pull requests on your desktop or in the terminal. Open <a href="#inbox">Codiff Inbox</a> with <code>codiff -i</code>.
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./web/src/assets/codiff-dark.webp" />
    <img alt="Codiff Inbox showing a pull request that needs feedback and the finding behind it" width="48%" src="./web/src/assets/codiff-light.webp" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./web/src/assets/codiff-tui-dark.webp" />
    <img alt="Codiff terminal showing a split diff with production files above tests" width="48%" src="./web/src/assets/codiff-tui-light.webp" />
  </picture>
</p>

## Why Codiff

- **Triage pull requests.** Follow individual GitHub repositories in [Inbox](#inbox). See what’s ready to merge, what needs feedback and what needs your decision.
- **Check the reasoning.** Open an agent finding at the exact line in the diff. Edit the suggested feedback before sending it.
- **Review local work.** Compare branches, walk through commits and stage changes alongside the diff. Use `codiff -w` for a guided walkthrough.
- **Comment inline.** Post comments on GitHub pull requests and GitLab merge requests, or copy them as Markdown.
- **Follow the code.** Cmd/Ctrl-click an identifier to find likely local definitions without starting a language server.

## Download

Install with Homebrew:

```bash
brew install --cask nkzw-tech/tap/codiff
```

Download the latest Codiff app from [GitHub Releases](https://github.com/nkzw-tech/codiff/releases).

Homebrew and the Linux Debian and RPM packages install the `codiff` shell command automatically. If you install the macOS app directly, choose **Codiff > Install Terminal Helper**.

## Command Line

```bash
codiff .                   # Review local changes
codiff -i                  # Open Inbox
codiff pr 42               # Review a pull request
codiff --tui -i            # Open Inbox in the terminal
codiff /path/to/repository # Review another checkout
```

### Terminal review

The macOS, Linux, and Windows apps each include one `codiff` command. It opens the desktop app by default. Use `--tui` (`-t` or `--terminal`) to review in the terminal, or `--app` (`-a`) to open the desktop app. Both interfaces accept the same local Git targets and GitHub pull requests.

With a clean working tree, the TUI opens history with the latest commit selected. With local changes, it opens their diff.

Inside a terminal review, press `H` to browse the current branch’s commit history or `P` to browse open GitHub pull requests. In history, type part of a commit subject, author, or SHA to filter the loaded commits. In the PR list, type title words to search all open PRs in the repository, or enter a number such as `#42` to find that PR. Use the arrow keys to select a result and press Enter to review it. Tab switches lists and Esc returns to the current review. Select **Local changes** in history to return to your working tree.

In the file tree, press `w` to open a cached walkthrough or generate one for the current review. Press `w` again to return to the file tree. Switching back resumes the same walkthrough stop.

On your first interactive `codiff --tui` review, the CLI asks where plain `codiff` should open in the future. That review opens in the terminal either way. You can also set `settings.interface` to `"app"` or `"tui"` in `codiff.jsonc`. Commands specific to an interface go there automatically.

Choose **Settings → General → Default view** or set `settings.defaultView` to `"review"` (default) or `"inbox"` to control what plain `codiff` opens in either interface. Use `codiff .` for local changes or `codiff -i` for Inbox regardless of this preference.

On Windows, extract the release zip, open Codiff, and choose **File > Install Terminal Helper**. Open a new terminal to use `codiff`.

```bash
codiff --tui
codiff --tui -w --commit HEAD
codiff --tui pr 75
```

The terminal reads the desktop app's settings and shares viewed hunks and context-free walkthroughs for matching text patches. Both clients save line comments as you type. Open the same local review or GitHub PR in either client to resume. If both clients are open, return to the other window or refresh it to pick up saved edits.

On a GitHub PR, `c` drafts a comment, `C` posts one immediately, and `S` submits the pending review. Each review action (Comment, Approve, or Request Changes) keeps its own draft summary. Drafts stay local until you submit them. In a local review, quitting the terminal prints your comments as Markdown and keeps the drafts for your next session. Press `?` for terminal shortcuts.

Walkthroughs support Codex, Claude Code, OpenCode, Pi, and Antigravity. Use the matching session flag to include the conversation that led to the change. For example:

```bash
codiff --tui -w --agent opencode --opencode-session <session-id>
```

In [Rex](https://www.superlogical.com/rex), `codiff setup rex` adds actions that open the terminal review in a pane beside your terminal. Press `shift+cmd+r` to choose what to review and again to close it. The key, where the pane opens, and the arguments every review starts with are in `codiff.lua` beside Rex's `init.lua`. Set `agent` there, such as `agent = "pi"`, and pressing the key in a terminal with only a shell starts that agent and opens the review beside it in one step, or bind `codiff_toggle` with `agent=pi` to a key of your own. With Codiff set up in Rex, an agent's skill opens its walkthrough in a pane too. `codiff setup skill` installs the Codiff skill for the agents it finds, and `codiff setup rex --remove` takes the actions out of Rex again.

### Review targets

Review a specific commit:

```bash
codiff a1b2c3d
```

Review the current branch against a target branch:

```bash
codiff main
```

Review a GitHub pull request or GitLab merge request using the current repository remote:

```bash
codiff pr 75
codiff pr 75 --remote upstream
codiff pr owner:my-feature-branch
codiff mr 23
```

Numbered pull requests prefer `origin`. Use `--remote upstream` to target a fork’s parent directly. If GitHub can’t find a PR on `origin`, Codiff offers matching PRs from other GitHub remotes and waits for you to choose one.

Branch lookup uses `gh` and selects an open GitHub pull request. Include `owner:` for pull
requests from forks.

Full GitHub and GitLab review URLs are also supported. GitLab hosts and nested project paths are
derived from the URL or local Git remote and authenticated through `glab`; Codiff does not require
instance-specific configuration.

In the desktop app, use **PRs** or **MRs** next to **History** to browse the current repository's
reviews. The sidebar starts with open requests, including drafts, sorted by most recently updated.
Select a request to open its review while keeping the list in view.

Start with an LLM-generated narrative walkthrough. When generating a walkthrough without an
explicit target, Codiff uses local changes when present and falls back to `HEAD` when the working
tree is clean:

```bash
codiff -w
codiff -w a1b2c3d
```

### Open PRs from agent chats

To opt in, tell your agent “For any PRs, always link to the Codiff app locally.” With the Codiff skill installed, that works for the current conversation. To make it stick across chats, add this instruction to your agent’s instructions file (for example, `~/.codex/AGENTS.md`):

> In chat, link GitHub pull requests as `[#42](https://codiff.dev/open#github.com/owner/repo/pull/42)` so they open in my local Codiff app. Keep direct links to specific comments, files, and checks on GitHub.

The browser may ask permission to open Codiff. The repository and PR number stay in the URL fragment and are never sent to codiff.dev. The page also offers **Open on GitHub**. In clients that support custom protocols, use `codiff://github.com/owner/repo/pull/42` to skip the browser entirely.

Codiff opens the diff using your local checkout. If it can’t find one, choose a folder or confirm a clone. You don’t need an Inbox subscription.

### Local web panel

Run `codiff --web` in a repository and open the printed URL in a browser or an app's local browser panel. Keep the command running. Use `codiff --web HEAD`, a branch, or a range to choose a revision. Add `-w` to generate a walkthrough or `--walkthrough-file <file>` to load one you already have. After installing the updated skill, use `$codiff web` in Codex or `/codiff web` in Claude Code instead of opening a desktop window.

The panel shows the local diff, history, walkthroughs and change notifications. It saves inline comments and viewed hunks in Codiff's local review database. Narrow panels default to a unified diff without changing your saved layout.

**Copy** copies all comments as Markdown. **Send** forwards new and edited comments with their diff context to the conversation that started the panel. A checkmark records the handoff while the panel server is running, including across browser reloads. Codex queues the message and attempts to resume the thread. Claude Code does not confirm delivery. When started outside either agent, the command prints a JSON line with `type: "feedback"` and `markdown`.

**Ask** and walkthrough generation use the configured agent CLI, which may send code to its model provider. The panel cannot edit source files, commit, post to GitHub or upload a shared walkthrough.

The URL grants access to this review and its agent actions. Keep it private, including the fragment after `#`. The server only listens on `127.0.0.1`, on port 26343 when it is free, so Codex can remember that you allowed it. It stops after five minutes without an initial connection, 30 seconds after the last panel disconnects, or immediately on Ctrl+C.

For a remote checkout, start `codiff --web` on the remote host. On your computer, forward the port from the printed URL:

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:26343:127.0.0.1:26343 user@remote
```

Open the original URL with the same port on your computer. Both commands must stay running. A managed cloud session needs a private forwarding route to the browser. If the host app cannot open a local URL, use a regular browser with the same connection.

### Sharing a walkthrough

When walkthrough sharing is available for your Git identity, generate and upload the same
walkthrough without opening Codiff. The same default applies to generated walkthroughs, and the
command prints the final URL:

```bash
codiff --share
codiff --share HEAD
```

Show all available options:

```bash
codiff --help
```

Codiff prints its own shell completions for bash, fish and zsh. They complete every flag, the
values those flags accept, and Git refs for the ref argument:

```bash
# bash, in ~/.bashrc
source <(codiff --completions bash)

# fish, in ~/.config/fish/completions/codiff.fish
codiff --completions fish | source

# zsh, on the fpath
codiff --completions zsh > ~/.zsh/completions/_codiff
```

Launching Codiff in multiple repositories opens a separate native window for each repository.

## Inbox

Sign in with `gh auth login` if needed. Run `codiff -i` and choose the GitHub repositories you want to follow. Your subscriptions stay on this machine and leave your GitHub watch settings unchanged. On macOS, enable background updates to keep Inbox current while Codiff is closed.

To bring in personal GitHub notifications, open **Settings → Notifications**. Choose mentions, participating conversations or all active notifications, including conversations read on another device. **Review requests** links to the PR and its latest Codiff assessment. Use **Teach Codiff** on a conversation to preview how your [triage rules](docs/inbox-cli.md#notifications) would handle similar updates.

Choose **Monitor** for GitHub updates, **Review** for agent findings or **Automate** to start a discussion about actionable findings. Codex keeps one [review thread](docs/inbox-cli.md#review-threads) per repository. Background reviews use temporary workers and save their findings in Inbox. You can connect an existing thread in **Settings → Inbox**.

In the desktop app, select a card to read the findings. Click a file and line number to inspect the code, or click the pull request title to open the full diff. Use **Cmd/Ctrl+1** for Inbox and **Cmd/Ctrl+2** for Review.

**Review** opens an editable draft. **Review & discuss** puts the conversation and your draft beside the diff. **Merge** shows checks and merge options. You choose when to post feedback or merge.

Agents can read the local cache with `codiff inbox list --json` and `codiff inbox show 'owner/repo#42' --json`. See the [CLI guide](docs/inbox-cli.md) and [webhook and self-hosting guide](docs/inbox-relay.md).

## Desktop review

The file tree and diff use the same order. Production files come first, followed by tests and other files. Choose **Path** beside the file filter or turn off **Production first** in Settings → Diffs to restore path order. Walkthroughs keep their authored sequence.

Inbox and Review use the same file paths to estimate production changes. Benchmarks, evaluations and fixtures count as tests. Standalone playgrounds and tools count as other files. Source code under paths like `src/tools/` still counts as production.

With focus outside an editor or input, use **J** and **K** to move between hunks and comments or between walkthrough steps. **V** toggles Viewed. In the file tree, press **V** to mark a file viewed, then **J** to jump to the next unviewed file in the filtered list. The search wraps around once.

For local changes, open **Commit** in the top right to select files and edit the message alongside the diff. Choose **Amend Previous Commit** to load the latest commit message. **Amend** rewrites that commit locally with the selected files. Deselect all files to edit just the message.

## Command Bar

Open the command bar with <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> on macOS, or
<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> on other platforms. Type to filter commands, use
<kbd>Up</kbd>/<kbd>Down</kbd> to move through results, press <kbd>Enter</kbd> to run the selected
command, and press <kbd>Esc</kbd> to close it.

The command bar includes actions for common review workflows:

- Focus File Filter
- Find in Diffs
- Show File Tree, Show History, and Show Walkthrough
- Browse Pull and Merge Requests
- Copy Review Comments
- Copy Review Comments and Close
- Toggle Viewed for the currently selected file
- Toggle Diff Layout, with the target layout action shown as the hint
- Open the currently selected file in your editor
- Toggle Sidebar
- Reload Window

## Configuration

Codiff reads `codiff.jsonc` from `CODIFF_CONFIG_DIR` when set, then `$XDG_CONFIG_HOME/codiff`
when `XDG_CONFIG_HOME` is an absolute path, or `~/.codiff` otherwise. Empty values count as unset.
Window state, update state, and saved walkthroughs use the same directory.
Open `Codiff > Open Config File...` to
create the file with defaults and open it in your editor. The file supports JSONC comments and
trailing commas, includes a JSON schema reference for editor completion, and is watched while Codiff
is running so changes apply to open windows.

Set `settings.showWhitespace` to `true` to show whitespace-only changes in diffs and file line
counts; when it is `false`, Codiff hides those changes from the working-tree review state.

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/nkzw-tech/codiff/main/core/config/codiff-config.schema.json",
  "settings": {
    "agentBackend": "codex",
    "agyModel": "agy-default",
    "agyReasoningEffort": "",
    "claudeModel": "sonnet",
    "codeFontFamily": "",
    "codeFontSize": 13,
    "copyCommentsOnClose": false,
    "defaultView": "review",
    "diffStyle": "split",
    "editorCommand": "",
    "lastRepositoryPath": "",
    "openAIModel": "gpt-6.1-terra",
    "openAIReasoningEffort": "",
    "opencodeModel": "opencode-default",
    "piModel": "pi-default",
    "productionFirst": true,
    "showWhitespace": false,
    "theme": "system",
    "walkthroughPrompt": "",
    "wordWrap": false,
  },
  "keymap": {
    "commandBar": "Mod+k",
    "diffSearch": "Mod+f",
    "fileFilter": "Mod+p",
    "toggleViewed": "v",
    "nextHunk": ["Ctrl+ArrowDown", "j"],
    "prevHunk": ["Ctrl+ArrowUp", "k"],
    "nextSearchMatch": "Enter",
    "openFile": "Mod+Shift+o",
    "prevSearchMatch": "Shift+Enter",
    "closeSearch": "Escape",
    "submitComment": "Mod+Enter",
    "askAgent": "Mod+Alt+Enter",
    "discardComment": "Escape",
    "switchToInbox": "Mod+1",
    "switchToReview": "Mod+2",
    "toggleSidebar": "Mod+Shift+b",
  },
}
```

Set `settings.editorCommand` to customize file opening. Use `{file}` for the selected file,
`{line}` for its line number when available, and `{repo}` for the repository root, for example
`"subl \"{repo}\" \"{file}\""`.

Choose `View > Diff > Split` or `View > Diff > Unified`, use Toggle Diff Layout in the command bar,
or set `settings.diffStyle` to `split` for side-by-side diffs or `unified` for unified diffs.
Choose `View > Diff > Word Wrap`, use Toggle Word Wrap in the command bar, or set
`settings.wordWrap` to `true` to wrap long diff lines.
Choose `View > Diff > Expand Unchanged Lines` or set `settings.expandUnchanged` to `true` to show
full files instead of collapsing unchanged lines between hunks.
Set `settings.renderMarkdownAs` to `source` to open Markdown files as text diffs by default instead
of rendered previews.
Choose `View > Diff > Font Size`, use the code font size commands in the command bar, or use
<kbd>Cmd/Ctrl</kbd>+<kbd>+</kbd>, <kbd>Cmd/Ctrl</kbd>+<kbd>-</kbd>, and
<kbd>Cmd/Ctrl</kbd>+<kbd>0</kbd> to change only diff and code rendering font size.
Desktop and terminal code views use **Licht** in light mode and **Dunkel** in dark mode by default.
The terminal bundles the bat and delta TextMate versions and follows `settings.theme`, using the
terminal background in system mode.

On desktop, set `settings.codeTheme` to a Zed theme file such as `"themes/my-theme.json"` for all appearances,
or to `{ "light": "themes/day.json", "dark": "themes/night.json" }`. Omitted modes use Codiff’s
bundled [Licht](core/themes/licht.json) and [Dunkel](core/themes/dunkel.json). Paths and installed
npm package entries (e.g. `"my-theme/themes/day.json"`) resolve from the config directory. In a
Zed theme, `style.created` and `style.deleted` control addition and deletion colors. Save
`codiff.jsonc` again after editing a theme file to reload its colors.

Set `settings.codeFontFamily` manually to an installed CSS font family name, for example
`"JetBrains Mono"` or `"SF Mono"`. Leave it empty to use Codiff's bundled mono stack.
Use `Mod` for <kbd>Cmd</kbd> on macOS and <kbd>Ctrl</kbd> on other platforms. Shortcut strings can
combine `Mod`, `Ctrl`, `Alt`, `Shift`, or `Meta` with a key, for example `Mod+k` or
`Alt+Enter`. Use `Plus`, `Comma`, and `Space` for those keys. Next hunk and Previous hunk
accept multiple shortcuts separated by commas.

In Settings → Shortcuts, click the keys to record a shortcut, then click the checkmark to apply it.
Escape cancels recording and Tab moves through the controls. Use the pencil to type a shortcut,
bind `Escape` or `Tab`, or enter multiple shortcuts.

## Walkthroughs

Codiff uses a local agent CLI for walkthroughs and inline review assistance. On the first launch
without an existing config file, it selects the first installed CLI in this order: Codex, Claude
Code, OpenCode, Pi, then Antigravity. This checks executable presence only and persists the selection. If none
are installed, Codiff keeps Codex as the default. After that, select a backend with the
`settings.agentBackend` config value (or the `--agent` flag for a single launch) and the `Agent`
application menu:

- `codex` (default) — the OpenAI Codex CLI, configured with `settings.openAIModel`.
- `claude` — the [Claude Code](https://claude.com/claude-code) CLI, configured with `settings.claudeModel`.
- `opencode` — the [OpenCode 2](https://opencode.ai/docs/cli/) CLI, configured with
  `settings.opencodeModel`.
- `pi` — the Pi CLI, configured with `settings.piModel`.
- `agy` — the Antigravity CLI, configured with `settings.agyModel` and
  `settings.agyReasoningEffort`.

When Antigravity is active, its `Model` and `Reasoning Effort` menus load the available models from
the installed `agy models` command in the background. Choose `Antigravity default` to defer to
Antigravity's configured model, or pick a specific model such as `Gemini 4 Neon`, `Gemini 4 Hydrogen`,
or `Claude Opus 5.5`; the `Reasoning Effort` submenu updates automatically to show only the effort
levels supported by the selected model (and disables itself for fixed-effort models such as
`Orchestrator`). Selecting a model that does not support the currently chosen effort resets
`settings.agyReasoningEffort` to `Default`. Custom model IDs remain configurable in
`settings.agyModel`. Run `agy` once in Terminal to sign in before using `codiff --agent agy -w`.

When Pi is active, its `Model` menu loads the model list from the installed `pi --list-models` command. Choose `Pi default` to defer to Pi's configured default, or select a specific provider/model. You can also set `settings.piModel` to a provider-qualified ID such as `github-copilot/gpt-6.1-terra`. IDs missing from the discovered list remain configurable and appear as custom choices; Codiff passes them to `pi --model` rather than silently reverting to `pi-default`. If Pi cannot resolve a selected ID, Codiff surfaces Pi's error.

The Codex `Model` and `Reasoning Effort` menus load the installed CLI's model catalog in the
background. They offer its visible models and supported reasoning efforts, including new models
without a Codiff update. The CLI determines model visibility for its configured account and
provider. Models omitted from a successful catalog remain configurable by ID; a selected model
missing from the catalog appears as a custom choice.
If discovery fails or an older CLI does not support it, the predefined model choices remain
available, and selecting Codex or changing configuration retries discovery. Custom model IDs in
`settings.openAIModel` are also accepted.

Codex defaults to GPT-6.1 Terra with medium reasoning. With automatic reasoning selected,
default walkthroughs of 100 or more reviewable hunks use GPT-6.1 Sol with low reasoning.
Unavailable models fall back to Terra and then Sol, skipping the model already attempted.
Saved model selections are preserved; select GPT-6.1 Terra and leave `openAIReasoningEffort`
empty to adopt the new defaults. A saved GPT-5.5 selection can recover through fallback when
it is unavailable, since GPT-5.5 has retired from Codex with ChatGPT sign-in.

Set `settings.openAIReasoningEffort` to an effort supported by your selected model, for example
`"high"` with `settings.openAIModel` set to `"gpt-6.1-sol"`. Selecting a different model in the menu
resets an explicit effort that the new model does not advertise. Leave the effort empty to keep
Codiff's existing defaults for its predefined models and inherit Codex settings for other models.
An unsupported explicit effort reports an error rather than triggering a model fallback.
An explicit effort also applies to a fallback model; clear it to use that model's default.
Walkthrough caches include Codiff's resolved reasoning effort, so a changed model default or
explicit effort does not reuse the previous effort's result.

When a fallback succeeds, Codiff saves that model unless you changed the selection during the
run. An explicit effort keeps the selected model for large walkthroughs too.

Install the backend you want and verify it is available before using `codiff -w`:

```bash
codex --version
claude --version
opencode --version
pi --version
agy --version
```

Codiff looks for the CLI on `PATH` and the usual install locations. On macOS, it also recognizes
the CLI embedded in `Codex.app` or `ChatGPT.app` under `/Applications` or `~/Applications`. It does
not run your shell startup files to discover CLIs. If a CLI is installed somewhere else, launch
Codiff with an explicit path:

```bash
CODIFF_CODEX_PATH=/absolute/path/to/codex codiff -w
CODIFF_CLAUDE_PATH=/absolute/path/to/claude codiff --agent claude -w
CODIFF_OPENCODE_PATH=/absolute/path/to/opencode codiff --agent opencode -w
CODIFF_PI_PATH=/absolute/path/to/pi codiff --agent pi -w
CODIFF_AGY_PATH=/absolute/path/to/agy codiff --agent agy -w
```

Claude Code rides your existing `claude` login (subscription or `ANTHROPIC_API_KEY`); run `claude`
once and complete `/login` if you have not already.

OpenCode keeps its own configured model when `settings.opencodeModel` is `opencode-default`.
Choose another model from the application `Model` menu, or set a provider-qualified id such as
`anthropic/claude-sonnet-4-6`, `openai/gpt-5.5`, or another model available to your OpenCode
account. When Codiff launches OpenCode for walkthroughs or review assistance and an explicit model
is unavailable, it retries with OpenCode's configured default and persists that fallback. The
managed `/codiff` command runs directly in OpenCode, so OpenCode reports access errors for its
selected model; choose `opencode-default` when portability is more important than pinning.

Set `settings.walkthroughPrompt` to add custom instructions to generated walkthrough prompts. Use it
to request a specific language, tone, or level of detail while Codiff keeps its walkthrough guide,
hunk ids, review-order constraints, and JSON schema in place.

To drive Codiff from your agent, install its integration from the application menu under
`Install Skill`, then choose Codex, Claude Code, Pi, OpenCode, or Antigravity. Codiff updates keep the installed
skill current. The OpenCode integration also installs a managed `/codiff` command that uses
`settings.opencodeModel`; choosing `opencode-default` leaves the command unpinned. Invoke it from
the agent:

```text
$codiff       /codiff        # author a narrative walkthrough and open Codiff
```

In OpenCode, `/codiff` uses the model selected in Codiff while `$codiff` runs as part of the
current session and therefore uses that session's active model.

`codiff` asks Codiff for the current authoring guide (`codiff --walkthrough-guide`), writes a
narrative walkthrough JSON to a temporary file, and opens Codiff on it with `--walkthrough-file`
plus the current session id. Because the guidance lives in Codiff, the installed skill stays a thin
shim while the walkthrough sees the original conversation context without a lossy summary handoff.

## Development

Use Node.js 24.22.0 or later on the 24.x line, or 26.12.0 or later.

```bash
vp install
vp build
vpr codiff
```

For live development:

```bash
vpr dev
ELECTRON_RENDERER_URL=http://127.0.0.1:5173 vpr electron
```

To try lightweight Mod/Ctrl-click definition navigation against a deterministic temporary Git
repository, run `vpr example:definition-navigation`. See the
[definition navigation example](examples/definition-navigation/README.md) for the expected flow.

Useful checks:

```bash
vp check
vp test
vp build
```

Run `vpr test:integration` to build and test the public sharing service.

## Contributing

Found an issue, or want to improve something? See the
[contributing guide](CONTRIBUTING.md) for local application and public web
service setup.
