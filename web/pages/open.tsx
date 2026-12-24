import { useEffect, useRef, useState } from 'react';
import { parseReviewLink } from '../../electron/review-link.js';

// Keep private repository names in the fragment. Nothing here needs a session,
// an API request, or a server-side redirect.
export default function OpenReview() {
  const [link, setLink] = useState<ReturnType<typeof parseReviewLink>>();
  const opened = useRef('');
  useEffect(() => {
    const open = () => {
      const next = parseReviewLink('codiff://' + window.location.hash.slice(1));
      setLink(next);
      if (next && next.native !== opened.current) {
        opened.current = next.native;
        window.location.href = next.native;
      }
    };
    open();
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, []);
  return (
    <main className="codiff-status-page">
      <section className="codiff-status">
        {link ? (
          <>
            <strong>
              {link.repo} #{link.number}
            </strong>
            <a className="codiff-status-action" href={link.native}>
              Open in Codiff
            </a>
            <a href={link.url} rel="noreferrer">
              Open on GitHub
            </a>
          </>
        ) : link === null ? (
          <strong>Invalid pull request link</strong>
        ) : null}
      </section>
    </main>
  );
}
