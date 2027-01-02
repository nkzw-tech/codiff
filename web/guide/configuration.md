---
description: Where codiff.jsonc is and every setting with its default value.
---

# Configuration

In the desktop app, change most settings in **Settings**, which you open with the gear in the top right. Everything is saved in one file that the terminal and the browser panel read too.

## The configuration file

In the desktop app, choose **Open Config File** in the application menu or the command bar. The file is called `codiff.jsonc` and is in the first of these folders:

1. `CODIFF_CONFIG_DIR`, if you set it
2. `$XDG_CONFIG_HOME/codiff`, if `XDG_CONFIG_HOME` is set
3. `~/.codiff`

It accepts comments and trailing commas. Editors that support JSON schemas suggest the available settings. The app and the terminal apply changes as soon as you save. In the browser panel, reload the page.

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/nkzw-tech/codiff/main/core/config/codiff-config.schema.json",
  "settings": {
    "diffStyle": "unified",
    "wordWrap": true,
  },
}
```

## General

| Setting           | Default    | Description                                                                             |
| ----------------- | ---------- | --------------------------------------------------------------------------------------- |
| `interface`       |            | Open `codiff` in the `app` or the terminal (`tui`). The app is used if this is not set. |
| `defaultView`     | `"review"` | Show the `review` or the `inbox` when you run `codiff` without a target.                |
| `checkForUpdates` | `true`     | Look for a new version once a day.                                                      |
| `theme`           | `"system"` | Use `light` or `dark`, or follow the `system`.                                          |

## Diffs

The terminal uses only `diffStyle` and `showWhitespace` from this list. It always sorts files by path. `codeTheme` works only in the desktop app.

| Setting            | Default     | Description                                                                |
| ------------------ | ----------- | -------------------------------------------------------------------------- |
| `diffStyle`        | `"split"`   | Show old and new code side by side (`split`) or in one column (`unified`). |
| `diffView`         | `"new"`     | Use the `new` connected split diff view or the `classic` diff view.        |
| `productionFirst`  | `true`      | Show production code before tests and other files.                         |
| `showWhitespace`   | `false`     | Include changes that only affect whitespace.                               |
| `expandUnchanged`  | `false`     | Show whole files instead of only the changed parts.                        |
| `wordWrap`         | `false`     | Wrap long lines.                                                           |
| `renderMarkdownAs` | `"preview"` | Open Markdown files as a rendered `preview` or as `source`.                |
| `codeFontFamily`   | `""`        | Name of an installed font. Empty uses the included font.                   |
| `codeFontSize`     | `13`        | Size of the code in pixels.                                                |
| `codeTheme`        | `""`        | [Colors for code](#code-colors).                                           |

## Comments

The terminal uses only `reviewCommentsPrefix`. `copyCommentsOnClose` works only in the desktop app.

| Setting                | Default                             | Description                                            |
| ---------------------- | ----------------------------------- | ------------------------------------------------------ |
| `reviewCommentsPrefix` | `"# Address these Review Comments"` | Text placed above copied and sent comments.            |
| `copyCommentsOnClose`  | `false`                             | Copy your comments when you close a window.            |
| `showOutdated`         | `false`                             | Show pull request comments on lines that have changed. |

## Agents

| Setting                 | Default              | Description                                                                       |
| ----------------------- | -------------------- | --------------------------------------------------------------------------------- |
| `agentBackend`          | `"codex"`            | The [agent](./agents) to use: `codex`, `claude`, `opencode`, `pi` or `agy`.       |
| `openAIModel`           | `"gpt-6.1-terra"`    | Model for Codex.                                                                  |
| `openAIReasoningEffort` | `""`                 | Reasoning effort for Codex. Empty uses the default for the model.                 |
| `claudeModel`           | `"sonnet"`           | Model for Claude Code: `opus`, `sonnet` or `haiku`.                               |
| `opencodeModel`         | `"opencode-default"` | Model for OpenCode, such as `anthropic/claude-sonnet-4-6`.                        |
| `piModel`               | `"pi-default"`       | Model for Pi, such as `github-copilot/gpt-6.1-terra`.                             |
| `agyModel`              | `"agy-default"`      | Model for Antigravity.                                                            |
| `agyReasoningEffort`    | `""`                 | Reasoning effort for Antigravity.                                                 |
| `walkthroughPrompt`     | `""`                 | [Extra instructions](./walkthroughs#customize-the-explanations) for walkthroughs. |

The `-default` values leave the choice to the agent's own configuration. With the default Codex settings, Codiff uses a different model for walkthroughs with 100 or more changes. If a model is not available, Codiff tries another one and saves it when that works.

## Editor

The desktop app opens files in VS Code when it is installed. To use another editor, set `editorCommand`:

```jsonc
{
  "settings": {
    "editorCommand": "subl \"{repo}\" \"{file}\"",
  },
}
```

`{file}` is the path of the file, `{line}` is the line number and `{repo}` is the folder of the repository. The environment variable `CODIFF_EDITOR` takes priority over this setting.

## Code colors

The desktop app can use a theme made for Zed. Give the path of the theme file, or one for each mode:

```jsonc
{
  "settings": {
    "codeTheme": {
      "light": "themes/day.json",
      "dark": "themes/night.json",
    },
  },
}
```

Paths are relative to the configuration folder. After you edit a theme file, save `codiff.jsonc` again to see the change.

## Terminal

The `terminal` section holds what applies only to the terminal:

```jsonc
{
  "terminal": {
    "walkthrough": false,
    "keys": {
      "next_file": ["n", "ctrl+n"],
    },
  },
}
```

- `walkthrough` decides whether a review you open with the key in [Rex](./terminal#use-codiff-in-rex) starts with a walkthrough. The default is `true`.
- `keys` changes the [terminal shortcuts](./shortcuts#terminal).
