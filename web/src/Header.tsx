import { Avatar, Button, DropdownMenu, useAction } from '@nkzw/design';
import { CaretDownIcon as CaretDown } from '@phosphor-icons/react/CaretDown';
import { Link } from '@void/react';
import { useEffect, useState } from 'react';
import { auth } from 'void/client/react';
import icon from './assets/icon.webp';
import SignInButton from './SignInButton.tsx';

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

export default function Header() {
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

  return (
    <header className="codiff-web-header">
      <div className="codiff-web-header-inner">
        <Link className="codiff-web-brand" href="/">
          <img alt="" className="codiff-web-brand-icon" draggable={false} src={icon} />
          <span>Codiff</span>
        </Link>
        {isPending ? (
          <div aria-hidden className="codiff-web-header-spacer">
            <SignInButton />
          </div>
        ) : session?.user ? (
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
                <CaretDown
                  aria-hidden
                  className="codiff-web-user-menu-chevron"
                  size={14}
                  weight="bold"
                />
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
        ) : (
          <SignInButton />
        )}
      </div>
    </header>
  );
}
