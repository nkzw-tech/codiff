---
description: Connect Codex, Claude Code, OpenCode, Pi or Antigravity and install the Codiff skill.
---

# Set up your agent

Connect the agent you already use. It can explain changes in Codiff, and you can open Codiff right from your conversation with it.

## Choose an agent

Codiff works with Codex, Claude Code, OpenCode 2, Pi and Antigravity. If one of them is installed and you are signed in, Codiff finds it and uses it with your account.

If you have more than one, choose your favorite under **Settings → Agents** in the desktop app or in the [configuration file](./configuration#agents). The terminal and the browser panel use the same choice.

To use another agent for a single review, add `--agent` with `codex`, `claude`, `opencode`, `pi` or `agy`:

```bash
codiff -w --agent claude
```

<details>
<summary>Codiff cannot find my agent</summary>

Tell Codiff where the agent is installed:

```bash
CODIFF_CLAUDE_PATH=/path/to/claude codiff -w --agent claude
```

For the other agents, use `CODIFF_CODEX_PATH`, `CODIFF_OPENCODE_PATH`, `CODIFF_PI_PATH` or `CODIFF_AGY_PATH`.

</details>

## Install the Codiff skill

The skill teaches your agent how to use Codiff. Install it for every agent Codiff finds:

```bash
codiff setup skill
```

In the desktop app, you can also choose an agent under **Install Skill** in the application menu.

Then ask for a review in your conversation:

| Codex           | Claude Code     | Result                                                     |
| --------------- | --------------- | ---------------------------------------------------------- |
| `$codiff`       | `/codiff`       | Opens a walkthrough of the change in Codiff.               |
| `$codiff web`   | `/codiff web`   | Opens it in a [browser panel](./web-panel) inside the app. |
| `$codiff share` | `/codiff share` | Uploads it and returns a [link](./sharing).                |

The skill also lets agents answer questions about pull requests, reviews and CI from the local [Inbox](./inbox).

## Open pull requests from chat

When your agent mentions a GitHub pull request, it can link to Codiff instead of GitHub. Click the link to see the diff in the desktop app.

With the skill installed, ask for it in your conversation:

```text
For any PRs, always link to the Codiff app locally.
```

To have it in every conversation, add this to your agent's instructions, such as `AGENTS.md` or `CLAUDE.md`:

```text
In chat, link GitHub pull requests like this:
[#42](https://codiff.dev/open#github.com/owner/repo/pull/42)
```

The link goes through codiff.dev, but the name of your repository is not sent there.
