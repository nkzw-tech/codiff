import { Avatar, Button, DropdownMenu, Holo, useAction } from '@nkzw/design';
import '@nkzw/design/nakazawa.css';
import '@nkzw/design/site.css';
import { Footer, Header } from '@nkzw/design/site';
import { CaretDownIcon as CaretDown } from '@phosphor-icons/react/CaretDown';
import { Link, type LinkProps } from '@void/react';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { auth } from 'void/client/react';
import CodiffLogo from './CodiffLogo.tsx';
import { signInWithGitHub } from './sharing/utils.ts';

const useAvatarPreload = (url: null | string | undefined) => {
  useEffect(() => {
    if (!url) {
      return;
    }

    const link = document.createElement('link');
    link.setAttribute('data-codiff-image-preload', 'authenticated-user-avatar');
    link.rel = 'preload';
    link.as = 'image';
    link.href = url;
    document.head.append(link);
    return () => link.remove();
  }, [url]);
};

function Account() {
  const { data: session, isPending } = auth.useSession();
  useAvatarPreload(session?.user.image);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [signOutError, setSignOutError] = useState(false);
  const { pending: isSigningOut, run: signOut } = useAction<void>(async () => {
    try {
      await auth.signOut();
      setAccountMenuOpen(false);
    } catch {
      setSignOutError(true);
    }
  });

  if (!session?.user) {
    return (
      <Button
        action={signInWithGitHub}
        aria-label="Sign in with GitHub"
        className={isPending ? 'codiff-web-account-pending' : undefined}
        disabled={isPending}
      >
        Sign in
      </Button>
    );
  }

  return (
    <DropdownMenu
      align="end"
      label={`Account menu for ${session.user.name}`}
      onOpenChange={(open) => {
        setAccountMenuOpen(open);
        if (open) {
          setSignOutError(false);
        }
      }}
      open={accountMenuOpen}
      trigger={
        <Button
          aria-label={`Account menu for ${session.user.name}`}
          className="codiff-web-user-menu-trigger"
          variant="quiet"
        >
          <Avatar
            decorative
            name={session.user.name}
            size="small"
            url={session.user.image ?? undefined}
          />
          <span className="codiff-web-user-name">{session.user.name}</span>
          <CaretDown aria-hidden className="codiff-web-user-menu-chevron" size={14} weight="bold" />
        </Button>
      }
    >
      <DropdownMenu.Item
        disabled={isSigningOut}
        onClick={() => {
          setSignOutError(false);
          signOut();
        }}
      >
        Sign out
      </DropdownMenu.Item>
      {signOutError && (
        <p className="codiff-web-user-menu-error" role="alert">
          Unable to sign out. Try again.
        </p>
      )}
    </DropdownMenu>
  );
}

const motion = globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)');
const subscribeToMotion = (notify: () => void) => {
  motion?.addEventListener('change', notify);
  return () => motion?.removeEventListener('change', notify);
};

export const canAnimate = () => motion?.matches ?? false;

export function SiteLink(props: LinkProps) {
  const animate = useSyncExternalStore(subscribeToMotion, canAnimate, () => false);
  return <Link {...props} prefetch="hover" viewTransition={animate} />;
}

export const github = 'https://github.com/nkzw-tech/codiff';

const homeLinks = [
  ['#install', 'Install'],
  ['#commands', 'Commands'],
] as const;

export default function SiteShell({
  children,
  guide = false,
  homeSection,
}: {
  children: ReactNode;
  guide?: boolean;
  homeSection?: string;
}) {
  return (
    <div className="codiff-web-shell" data-nkzw="auto">
      <Header
        actions={<Account />}
        brand={
          <SiteLink href="/">
            <CodiffLogo size={32} />
            Codiff
          </SiteLink>
        }
        github={github}
      >
        {homeLinks.map(([hash, label]) => {
          return homeSection === undefined ? (
            <SiteLink href={`/${hash}`} key={label}>
              {label}
            </SiteLink>
          ) : (
            <a aria-current={homeSection === hash ? 'location' : undefined} href={hash} key={label}>
              {label}
            </a>
          );
        })}
        <SiteLink aria-current={guide ? 'page' : undefined} href="/guide">
          Docs
        </SiteLink>
      </Header>
      {children}
      <Footer
        brand={
          <a className="nkzw-nakazawa" href="https://nakazawa.tech">
            <Holo variant="opal">Nakazawa Tech</Holo>
          </a>
        }
        github={github}
      >
        <a href={github + '/releases'}>Releases</a>
        <a href={github + '/issues'}>Issues</a>
        <Link href="/stats">Usage</Link>
      </Footer>
    </div>
  );
}
