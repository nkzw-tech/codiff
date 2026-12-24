// @ts-check

// The native URL and the fragment on codiff.dev/open share one grammar.
// No CLI arguments, paths, arbitrary hosts, or commands come from a link.
/** @param {string} address */
export function parseReviewLink(address) {
  const match =
    /^codiff:\/\/github\.com\/([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100})\/pull\/([1-9]\d{0,9})\/?$/i.exec(
      address,
    );
  if (!match || /\/\.{1,2}$/.test(match[1]) || Number(match[2]) > 2147483647) {
    return null;
  }
  const repo = match[1];
  const number = Number(match[2]);
  const path = `github.com/${repo}/pull/${number}`;
  return { number, repo, url: 'https://' + path, native: 'codiff://' + path };
}

/** @param {ReadonlyArray<string>} args */
export const reviewLinkArgument = (args) => args.find((arg) => /^codiff:/i.test(arg));
