import { SearchField, TableOfContents, useSearch } from '@nkzw/design';
import { Markdown } from '@nkzw/design/markdown';
import { ArrowLeftIcon } from '@phosphor-icons/react/ArrowLeft';
import { ArrowRightIcon } from '@phosphor-icons/react/ArrowRight';
import { BookOpenIcon } from '@phosphor-icons/react/BookOpen';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { GitDiffIcon } from '@phosphor-icons/react/GitDiff';
import { TerminalWindowIcon } from '@phosphor-icons/react/TerminalWindow';
import { TrayIcon } from '@phosphor-icons/react/Tray';
import { useRouter } from '@void/react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { previews } from '../previews.ts';
import SiteShell, { canAnimate, SiteLink } from '../SiteShell.tsx';
import { chapters } from './content.ts';
import { pages } from './pages.ts';
import './guide.css';

const icons = [BookOpenIcon, GitDiffIcon, TrayIcon, TerminalWindowIcon];
const entries = pages.flatMap(({ description, href, intro, sections, title }) => [
  { body: description + ' ' + intro, href, label: title, title },
  ...sections.map(({ body, id, label }) => ({
    body,
    href: `${href}#${id}` as const,
    label,
    title,
  })),
]);

const subscribeToPlatform = () => () => {};

function Navigation({ page }: { page: (typeof pages)[number] }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const shortcut = useSyncExternalStore(
    subscribeToPlatform,
    () => (/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'),
    () => '',
  );
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'k'
      ) {
        return;
      }
      event.preventDefault();
      if (menu.current?.getClientRects().length) {
        menu.current.open = true;
      }
      input.current?.focus({ preventScroll: true });
      input.current?.select();
      input.current?.scrollIntoView({ block: 'nearest' });
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);
  const { query, results, setQuery } = useSearch(entries, {
    getKeywords: (entry) => [entry.title, entry.body],
    getLabel: (entry) => entry.label,
  });
  return (
    <>
      <details className="guide-mobile" ref={menu}>
        <summary aria-controls="guide-navigation">
          <BookOpenIcon aria-hidden size={18} />
          Guide <CaretDownIcon aria-hidden size={15} />
        </summary>
      </details>
      <nav
        aria-label="Guide"
        className="guide-sidebar"
        id="guide-navigation"
        onClick={(event) => {
          if (menu.current && (event.target as Element).closest('a')) {
            menu.current.open = false;
          }
        }}
        onKeyDown={(event) => {
          if (
            event.nativeEvent.isComposing ||
            event.altKey ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey
          ) {
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            if (query) {
              setQuery('');
              input.current?.focus();
            } else {
              input.current?.blur();
              if (menu.current?.open) {
                menu.current.open = false;
                menu.current.querySelector('summary')?.focus();
              }
            }
          } else if (query.trim() && event.key === 'Enter' && event.target === input.current) {
            event.preventDefault();
            event.currentTarget.querySelector<HTMLAnchorElement>('.guide-results a')?.click();
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const links = Array.from(event.currentTarget.querySelectorAll('a'));
            const index = links.indexOf(event.target as HTMLAnchorElement);
            const next =
              event.key === 'ArrowDown' ? index + 1 : index === -1 ? links.length - 1 : index - 1;
            (links[next] ?? input.current)?.focus();
          }
        }}
      >
        <div aria-keyshortcuts="Meta+K Control+K" className="guide-search">
          <SearchField label="Search the guide" onChange={setQuery} ref={input} value={query} />
          {!query && shortcut && <kbd>{shortcut}</kbd>}
        </div>
        {query.trim() ? (
          <div className="guide-results">
            {results.length ? (
              results.map(({ href, label, title }) => (
                <SiteLink href={href} key={href}>
                  {label !== title && <small>{title}</small>}
                  {label}
                </SiteLink>
              ))
            ) : (
              <p>No matches. Try another search.</p>
            )}
          </div>
        ) : (
          chapters.map(({ name }, i) => {
            const Icon = icons[i];
            return (
              <div key={name}>
                <h2>
                  <Icon aria-hidden size={17} />
                  {name}
                </h2>
                {pages
                  .filter((p) => p.chapter === name)
                  .map(({ href, slug, title }) => (
                    <SiteLink
                      aria-current={page.slug === slug ? 'page' : undefined}
                      href={href}
                      key={slug}
                    >
                      {title}
                    </SiteLink>
                  ))}
              </div>
            );
          })
        )}
      </nav>
    </>
  );
}

function Outline({ page }: { page: (typeof pages)[number] }) {
  const [active, setActive] = useState('');
  useEffect(() => {
    const headings = page.sections.map(({ id }) => document.getElementById(id));
    function update() {
      const bottom =
        window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
      setActive(
        (bottom
          ? headings.at(-1)
          : headings.findLast((node) => node && node.getBoundingClientRect().top <= 64)
        )?.id ?? '',
      );
    }
    update();
    window.addEventListener('scroll', update);
    return () => window.removeEventListener('scroll', update);
  }, [page]);
  return (
    <aside className="guide-outline">
      <h2>On this page</h2>
      <TableOfContents
        items={page.sections.map(({ id, label, nested }) => ({ id, label, level: nested ? 3 : 2 }))}
        label="On this page"
        onChange={(id) => {
          window.location.hash = id;
        }}
        persistent
        side="left"
        value={active}
      />
    </aside>
  );
}

export default function Guide({ index }: { index: number }) {
  const router = useRouter();
  const page = pages[index];
  const previous = pages[index - 1];
  const next = pages[index + 1];
  const image = previews.find(({ slug }) => slug === page.slug);
  return (
    <SiteShell guide>
      <main className="guide" key={page.slug}>
        <Navigation page={page} />
        <article
          onClick={(event) => {
            // Markdown renders native anchors. Keep modified clicks and local fragments native.
            const link = (event.target as Element).closest<HTMLAnchorElement>(
              '.nkzw-markdown a[href^="/guide/"]',
            );
            if (
              !link ||
              event.defaultPrevented ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.shiftKey
            ) {
              return;
            }
            event.preventDefault();
            void router.visit(new URL(link.href), {
              viewTransition: canAnimate(),
            });
          }}
        >
          <h1>{page.title}</h1>
          {page.intro && <Markdown className="guide-intro">{page.intro}</Markdown>}
          {image && (
            <picture>
              <source media="(prefers-color-scheme: dark)" srcSet={image.dark} />
              <img alt={image.alt} height={1948} src={image.light} width={2960} />
            </picture>
          )}
          {page.sections.map(({ body, id, label, nested }) => {
            const Heading = nested ? 'h3' : 'h2';
            return (
              <section key={id}>
                <Heading id={id}>
                  <a href={'#' + id}>{label}</a>
                </Heading>
                {body && <Markdown>{body}</Markdown>}
              </section>
            );
          })}
          <nav aria-label="More guides" className="guide-pager">
            {previous && (
              <SiteLink href={previous.href}>
                <ArrowLeftIcon aria-hidden />
                {previous.title}
              </SiteLink>
            )}
            {next && (
              <SiteLink href={next.href} rel="next">
                {next.title}
                <ArrowRightIcon aria-hidden />
              </SiteLink>
            )}
          </nav>
        </article>
        <Outline page={page} />
      </main>
    </SiteShell>
  );
}
