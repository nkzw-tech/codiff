import { Avatar, Button, DropdownMenu, Holo, useAction } from '@nkzw/design';
import '@nkzw/design/nakazawa.css';
import { Footer, Header } from '@nkzw/design/site';
import { CaretDownIcon as CaretDown } from '@phosphor-icons/react/CaretDown';
import { Link } from '@void/react';
import { useEffect, useState, type ReactNode } from 'react';
import { auth } from 'void/client/react';
import icon from './assets/icon.webp';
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

export const github = 'https://github.com/nkzw-tech/codiff';

export default function SiteShell({ children }: { children: ReactNode }) {
  return (
    <div className="codiff-web-shell" data-nkzw="auto">
      <Header
        actions={<Account />}
        brand={
          <Link href="/">
            <img alt="" draggable={false} height={32} src={icon} width={32} />
            Codiff
          </Link>
        }
        github={github}
      >
        <a href="/#install">Install</a>
        <a href="/#commands">Commands</a>
        <a href={github + '#readme'}>Docs</a>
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
