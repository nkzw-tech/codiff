---
name: codiff
description: Open Codiff for a narrative code walkthrough or a shared walkthrough URL. Use when the user writes "$codiff", "/codiff", "$codiff share", "show me codiff", "open Codiff", or asks to review a change in Codiff.
metadata:
  short-description: Review and share code walkthroughs in Codiff
---

# Codiff

Use Codiff to review or share a **narrative walkthrough** of a code change.

You write the JSON yourself because you already hold the conversation that produced the
change. Codiff owns the format and authoring guidance, so this skill only handles the handoff.

## Choose The Mode

- When the user says `$codiff share public` or otherwise explicitly requests the public service,
  add `--public` to the share command. Do not mention or document this flag otherwise.
- Use **walkthrough share mode** when the request includes `share`, `upload`, `link`, `URL`, `web`,
  or browser wording and is about code changes. An underspecified `$codiff share` defaults to a
  walkthrough.
- Use **desktop mode** for plain `$codiff`, `/codiff`, "open Codiff", or "show me Codiff".
- In share mode, only pass `--open` when the user explicitly asks to open the resulting share in
  a browser. Otherwise return the URL without opening it.

## Walkthrough Workflow

1. **Get the current guidance from Codiff.** It explains the data model and prints the JSON
   schema:

   ```bash
   node scripts/open-codiff.mjs --guide
   ```

2. **Pick the change.** Default to the staged diff (`git diff --staged`). If the user named a
   target such as a commit, `HEAD`, a PR/MR, a range, or a path, use that. If nothing is
   staged, fall back to the working tree (`git diff`) and say so.

3. **Author the JSON** per the guide and write it to a unique temporary file outside the
   repository, such as `$TMPDIR/codiff-walkthrough-<id>.json`.

4. **Complete the selected handoff.**

   Desktop mode:

   ```bash
   node scripts/open-codiff.mjs --file /tmp/codiff-walkthrough-<id>.json /path/to/repository
   ```

   Share mode:

   ```bash
   node scripts/open-codiff.mjs --share [--public] --file /tmp/codiff-walkthrough-<id>.json /path/to/repository
   ```

   Share and open in the default browser:

   ```bash
   node scripts/open-codiff.mjs --share --open --file /tmp/codiff-walkthrough-<id>.json /path/to/repository
   ```

   Forward an explicit target after the flags:

   ```bash
   node scripts/open-codiff.mjs --share --file /tmp/codiff-walkthrough-<id>.json HEAD /path/to/repository
   node scripts/open-codiff.mjs --share --file /tmp/codiff-walkthrough-<id>.json mr 123 /path/to/repository
   ```

   The share command prints the final walkthrough URL to stdout. When the cached Cloudflare
   Access token is missing or unusable, Codiff automatically opens the system browser for
   authentication and resumes after sign-in. This authentication browser is independent of
   `--open`, which only controls whether the completed walkthrough is opened.

   **Agent integration:** Desktop launches link the most recent OpenCode session for the current
   project and run Codiff with the OpenCode backend. The launcher's `--share` path retains OpenCode
   as the authoring agent without attaching the conversation transcript. Codiff's managed
   `/codiff` command can use the OpenCode model selected in Codiff; direct `$codiff` skill mentions
   continue with the current session model.

   If a `hunkId` does not resolve, the command exits non-zero and prints the diff's real ids.
   Fix the document and rerun.

Emit walkthrough JSON only into the temporary file. In desktop walkthrough mode, do not
summarize the conversation back to the user. In walkthrough share mode, respond with the URL
printed by the command.
