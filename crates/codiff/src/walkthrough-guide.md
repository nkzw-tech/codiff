# Narrative walkthrough — authoring guide

This is codiff's guidance for authoring a **narrative walkthrough**: a compact review path
through a change, with ordered chapters, stops, and deterministic hunk ids from the live
diff. The diff content itself is not embedded. codiff computes the diff from the repository,
resolves hunk ids on load, and shows the real current diff. The format is Codiff's version 4,
so a walkthrough written for one opens in the other.

Write the JSON document to a **temporary file outside the repository**, check it against the
diff with `codiff --walkthrough-file <path> --check [target]`, and open it with
`codiff --walkthrough-file <path> [target]`.

Default to the **local changes**, which codiff shows with no target: the staged diff
(`git diff --staged`) and the working tree (`git diff`), untracked files included. If the user
named a target, use that: a commit, branch, pull request, ref range, or repository path, passed
to codiff as it is, such as `HEAD`, `main..feature`, or `pr 12`. Anchor every `hunkId`
against whichever diff you choose.

## Shape

- **`version` / `kind` / `title` / `focus`** — use `version: 4`, `kind: "narrative"`,
  a short walkthrough title, and a one- or two-sentence string describing the review focus.
- **`chapters[]`** — 1-6 compact sections in display order. A chapter is a conceptual group,
  not a file. Every chapter requires a unique string `id`, plus `title`, `icon`, `blurb`, and
  `stops`. For one- or two-file diffs, prefer one chapter unless there are clearly separate review
  phases. Keep `title` to 1-2 short words and at most 16 characters, e.g. `"UI"`, `"CLI"`,
  `"Tests"`, `"Docs"`, `"Runtime"`, `"Cleanup"`.
- **`chapters[].stops[]`** — the main review path. Use at most 2 stops for tiny changes,
  usually at most 3 for focused small changes, and at most 5 for compact multi-part changes.
  Treat these as ceilings, not targets, and use fewer whenever possible. Broader changes can use
  5-9 stops, but never exceed 14. A stop should represent one review idea and can include up to 14 ordered `hunkIds`.
  Give every stop a concise semantic `title` in roughly 2-6 words, such as
  `"Prevent duplicate payments"` or `"Preserve offline drafts"`. Never use a filename or path
  as the stop title.
- **`hunkIds[]`** — deterministic hunk ids from the live diff (see "hunkId format"), in the exact order
  codiff should show them. Default to one review idea per stop, not one hunk per stop. Use
  multiple ids when those hunks implement the same idea, invariant, behavior, or repeated pattern;
  cross-file and out-of-line order is allowed when it improves the review path. For 1-4 total
  hunks, usually write 1-2 stops. Some ids are synthetic hunks for binary, deferred,
  metadata-only, or otherwise non-textual changes; treat them like normal hunk ids and explain why
  that review unit matters.
- **`notes[]`** — optional short header notes for individual focused hunks: `{ hunkId, body }`.
  Use these when a specific hunk needs a label under its file header.
- **`support[]`** — changed hunks that should stay off the main path. Use it for generated files,
  lockfiles, snapshots, docs-only changes, and repeated mechanical edits unless they are essential
  to review. codiff adds any omitted live-diff hunks to support. Generated-like files are one
  synthetic hunk per changed section; never split them. codiff groups generated-only support items
  automatically, but keep behavior-relevant snapshots or artifacts on the main path. codiff also
  recognizes `linguist-generated` and `gitlab-generated` attributes from `.gitattributes`.
  Folder-name detection only applies to `__generated__` and `__snapshots__`; other folder names
  such as `codegen`, `gen`, and `generated` do not imply generated files. Filename rules still apply.

## Rules

- Do not provide `added`, `deleted`, `path`, `oldPath`, `status`, `anchor`, `repo`, `source`,
  `generatedAt`, `agent`, or `meta`. codiff computes those from the live diff.
- Every changed hunk should appear at most once in either a stop or support. codiff adds omitted
  live-diff hunks to support, but a clean document reads better.
- Order stops by review leverage, not by file path.
- Similar same-file hunks should usually be one stop with multiple `hunkIds`, not separate
  chapters or stops. Split them only when the reviewer needs different prose for different ideas.
- A Git hunk boundary is not a walkthrough boundary. Group hunks that only make sense together,
  and never create a stop whose explanation depends primarily on code assigned to another stop.
- Do not make one stop per file for broad changes. Group hunks that implement the same idea in
  one stop.
- Never split a generated-like file across stops or support items. Use its single synthetic hunk id.
- Keep `summary` to one concrete sentence. Keep `prose` short and specific. Do not use markdown
  headings, lists, or other block structure. Inline code is supported, though: wrap symbol names,
  file paths, flags, and other literals in backticks, e.g. `--walkthrough-file` or `renderInlineMarkdown`.
- Avoid generic filler, broad assurance language, and meta-explanatory labels.
- Do not invent bugs, risks, tests, or validation. Describe what the diff and conversation
  actually support.
- If a PR/MR description is available, use it only as author intent and orientation. Do not copy it
  into the walkthrough JSON; the diff and hunk ids remain the source of truth.

## hunkId format

Every `hunkId` has the shape `<file path>:<scope>:h<ordinal>`. The `<file path>` is
the file's repository-relative path, `<scope>` identifies the diff the hunk came from,
and `h<ordinal>` is the hunk's 1-based position within that file's patch (`h1`, `h2`, …).
The `<scope>` segment depends on which diff you anchored against:

- `staged` — the staged diff (`git diff --staged`).
- `unstaged` — the working-tree diff (`git diff`).
- `pull-request:<number>` — a pull request.
- `<commit SHA>` — every commit-like target: a single commit, a branch comparison, or a
  ref range. This is always the **full 40-character SHA of the diff's new (head) side**,
  resolved with `git rev-parse` — never a ref name or a `branch:`/`range:` prefix:
  - single commit (`codiff <ref>`): the resolved commit SHA.
  - branch comparison (`codiff <branch>` — current branch vs `<branch>`): the resolved
    **`HEAD`** SHA, _not_ `<branch>`.
  - ref range (`codiff base..head` or `base...head`): the resolved SHA of `head`.

A branch comparison also shows the local changes, and their hunks keep the `staged` or
`unstaged` scope.

## Validation

If a `hunkId` does not resolve, `--check` exits non-zero and prints the unresolved ids and the
diff's real ids. Fix the document and check it again until it says every hunk id resolves.
A stop that breaks the rules above, such as one with empty `prose`, more than 14 `hunkIds`, or a
hunk an earlier stop already covers, is left out when the walkthrough opens, without an error,
and `--check` fails only when no stop is left. Write the JSON with a file-writing tool or a quoted heredoc (`<<'EOF'`):
in zsh, `"$sha:h1"` expands to `.1`, so write `"${sha}:h1"`.

## Schema

The document must conform to the following JSON schema:

```json
{
  "additionalProperties": false,
  "properties": {
    "chapters": {
      "items": {
        "additionalProperties": false,
        "properties": {
          "blurb": {
            "type": "string"
          },
          "icon": {
            "enum": ["bug", "wrench", "path", "flask", "beaker", "doc", "gear"],
            "type": "string"
          },
          "id": {
            "type": "string"
          },
          "stops": {
            "items": {
              "additionalProperties": false,
              "properties": {
                "hunkIds": {
                  "items": {
                    "type": "string"
                  },
                  "maxItems": 14,
                  "minItems": 1,
                  "type": "array"
                },
                "id": {
                  "type": "string"
                },
                "notes": {
                  "description": "Optional short header notes for selected hunk ids. codiff shows each note under that focused diff header.",
                  "items": {
                    "additionalProperties": false,
                    "properties": {
                      "body": {
                        "type": "string"
                      },
                      "hunkId": {
                        "type": "string"
                      }
                    },
                    "required": ["hunkId", "body"],
                    "type": "object"
                  },
                  "type": "array"
                },
                "summary": {
                  "type": "string"
                },
                "title": {
                  "type": "string"
                },
                "importance": {
                  "enum": ["critical", "normal", "context"],
                  "type": "string"
                },
                "prose": {
                  "type": "string"
                }
              },
              "required": ["id", "hunkIds", "importance", "prose"],
              "type": "object"
            },
            "maxItems": 14,
            "type": "array"
          },
          "title": {
            "maxLength": 16,
            "type": "string"
          }
        },
        "required": ["id", "title", "icon", "blurb", "stops"],
        "type": "object"
      },
      "maxItems": 6,
      "type": "array"
    },
    "focus": {
      "type": "string"
    },
    "kind": {
      "const": "narrative",
      "type": "string"
    },
    "support": {
      "items": {
        "additionalProperties": false,
        "properties": {
          "hunkIds": {
            "items": {
              "type": "string"
            },
            "maxItems": 14,
            "minItems": 1,
            "type": "array"
          },
          "id": {
            "type": "string"
          },
          "notes": {
            "description": "Optional short header notes for selected hunk ids. codiff shows each note under that focused diff header.",
            "items": {
              "additionalProperties": false,
              "properties": {
                "body": {
                  "type": "string"
                },
                "hunkId": {
                  "type": "string"
                }
              },
              "required": ["hunkId", "body"],
              "type": "object"
            },
            "type": "array"
          },
          "summary": {
            "type": "string"
          },
          "title": {
            "type": "string"
          },
          "note": {
            "type": "string"
          },
          "reason": {
            "type": "string"
          }
        },
        "required": ["id", "hunkIds", "reason"],
        "type": "object"
      },
      "type": "array"
    },
    "title": {
      "type": "string"
    },
    "version": {
      "const": 4,
      "type": "number"
    }
  },
  "required": ["version", "kind", "title", "focus", "chapters"],
  "type": "object"
}
```
