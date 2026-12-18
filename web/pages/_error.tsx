import { Link, type ErrorPageProps } from '@void/react';

export default function ErrorPage({ error }: ErrorPageProps) {
  const missing = error.status === 404;
  return (
    <main className="codiff-status-page">
      <section className="codiff-status">
        <h1>{missing ? 'Page not found' : 'Unable to load this page'}</h1>
        {missing ? (
          <p>Check the link and try again.</p>
        ) : (
          <>
            <p>{error.message}</p>
            <p>
              Reference ID <code>{error.id}</code>
            </p>
          </>
        )}
        <Link className="codiff-status-action" href="/">
          Back to Codiff
        </Link>
      </section>
    </main>
  );
}
