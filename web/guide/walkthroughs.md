---
description: Let an agent explain a change step by step, include its conversation or write your own walkthrough file.
---

# Walkthroughs

A walkthrough guides you through a change one step at a time. An agent decides the order and writes the explanations. Codiff shows them next to the real diff.

## Create a walkthrough

```bash
codiff -w           # Uncommitted changes or the latest commit
codiff -w a1b2c3d   # A commit
codiff -w main      # The current branch compared with main
codiff -w pr 75     # A pull request
```

In a review that is already open, select the **Walkthrough** tab, or press <kbd>w</kbd> in the terminal.

## Read a walkthrough

- **Review focus** says what to pay attention to.
- **Chapters** group the steps. Each step covers one idea and can include code from several files.
- **Support** collects all other changes, such as lockfiles and generated files.

Press <kbd>J</kbd> and <kbd>K</kbd> to move between steps, or <kbd>n</kbd> and <kbd>p</kbd> in the terminal. <kbd>V</kbd> marks a step as viewed. You can comment on lines and ask questions as in any other review.

When you review uncommitted changes in the desktop app, you can commit them in the last step. The agent suggests a commit message that you can edit.

## Include the conversation

An agent that made a change knows why it made it. There are two ways to use that:

- **From the conversation:** ask for `$codiff` in Codex or `/codiff` in Claude Code. The agent writes the walkthrough itself. This needs the [Codiff skill](./agents#install-the-codiff-skill).
- **From the terminal:** pass the session ID with `--codex-session`, `--claude-session`, `--opencode-session`, `--pi-session` or `--agy-session`.

```bash
codiff -w --agent claude --claude-session <session-id>
```

## Customize the explanations

Set `walkthroughPrompt` in your [configuration](./configuration) to request a language, a tone or a level of detail:

```jsonc
{
  "settings": {
    "walkthroughPrompt": "Write for someone new to the codebase.",
  },
}
```

## Write your own

Tools can write a walkthrough as a JSON file. Print the guide with the current schema, check the file against a diff and open it:

```bash
codiff --walkthrough-guide
codiff --walkthrough-file tour.json --check
codiff --walkthrough-file tour.json
```
