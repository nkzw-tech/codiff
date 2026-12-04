/**
 * The agent's replies link to files, and the app has to turn a link's target
 * into a place it can show. These helpers read a target the way an agent
 * writes one.
 */

export type RepositoryFileLink = {
  lineNumber?: number;
  /** Relative to the repository root. */
  path: string;
};

/**
 * The Markdown view only keeps web addresses as link targets, and rewrites any
 * other target into one. So a file link is carried as a web address the app
 * owns. The `.invalid` domain is reserved and never exists on the internet,
 * so no real link can be mistaken for one of these.
 */
const FILE_LINK_ORIGIN = 'https://file.codiff.invalid';

/** These targets already mean something outside the repository, so they are left alone. */
const isOutsideLink = (target: string) => /^(?:https?:\/\/|mailto:|tel:|sms:)/i.test(target);

const decode = (target: string) => {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
};

/**
 * Agents write a file link in several ways: `core/App.tsx#L12`,
 * `core/App.tsx:12`, `./core/App.tsx` or the absolute path on disk.
 *
 * `parseRepositoryFileLink` reads each of them as a path inside the
 * repository, with a line when one is given. A target that names no file
 * gives null.
 */
const parseRepositoryFileLink = (
  target: string,
  repositoryRoot: string,
): RepositoryFileLink | null => {
  // A range such as `#L12-L20` or `:12-20` opens at its first line.
  const match = /^(.*?)(?:(?:#L|:)(\d+)(?:[-:]L?\d+)*)?$/.exec(
    decode(target).replace(/^file:\/\//, ''),
  );
  const root = repositoryRoot.replace(/\/+$/, '');
  const location = match?.[1] ?? '';
  const path = (
    location.startsWith(`${root}/`) ? location.slice(root.length + 1) : location
  ).replace(/^\.\//, '');

  // What is left must be a path inside the repository, not a page anchor or a file elsewhere.
  if (!path || path.startsWith('#') || path.startsWith('/') || path.split('/').includes('..')) {
    return null;
  }

  const lineNumber = match?.[2] ? Number(match[2]) : undefined;
  return { ...(lineNumber ? { lineNumber } : {}), path };
};

/**
 * A reply names files the way the agent wrote them, and the Markdown view
 * would turn those targets into broken web addresses.
 *
 * `linkRepositoryFiles` rewrites each link to a file into the app's own file
 * address before the reply is drawn. Web links and code blocks are untouched.
 *
 * The address also records whether the file is part of the change, because
 * such a link stays in the review and any other file opens in the editor. The
 * pane's styles read that to draw the two differently.
 */
export const linkRepositoryFiles = (
  markdown: string,
  repositoryRoot: string,
  changedPaths: ReadonlySet<string>,
) => {
  let insideCodeBlock = false;
  return markdown
    .split('\n')
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        insideCodeBlock = !insideCodeBlock;
        return line;
      }
      if (insideCodeBlock) {
        return line;
      }

      return line.replaceAll(/\]\(([^()\s]+)\)/g, (link, target: string) => {
        const fileLink = isOutsideLink(target)
          ? null
          : parseRepositoryFileLink(target, repositoryRoot);
        if (!fileLink) {
          return link;
        }

        const address = new URL(FILE_LINK_ORIGIN);
        address.searchParams.set('path', fileLink.path);
        if (fileLink.lineNumber) {
          address.searchParams.set('line', String(fileLink.lineNumber));
        }
        address.searchParams.set('opens', changedPaths.has(fileLink.path) ? 'review' : 'editor');
        return `](${address.href})`;
      });
    })
    .join('\n');
};

/** `readRepositoryFileLink` reads back a clicked link that `linkRepositoryFiles` wrote, and gives null for any other link. */
export const readRepositoryFileLink = (href: string): RepositoryFileLink | null => {
  const address = URL.parse(href);
  const path = address?.origin === FILE_LINK_ORIGIN ? address.searchParams.get('path') : null;
  if (!path) {
    return null;
  }

  const lineNumber = Number(address?.searchParams.get('line'));
  return { ...(lineNumber ? { lineNumber } : {}), path };
};
