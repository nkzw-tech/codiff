import { Thinking } from '@nkzw/codiff-core/react';
import { Button } from '@nkzw/design';
import { useState } from 'react';
import { auth } from 'void/client/react';
import { sessionUsername, signInWithGitHub, usePageTitle } from '../../src/sharing/utils.ts';

const pendingKey = 'codiff.inbox.device';

// Only the digest travels through the browser. Remove it before OAuth navigation.
const pendingDevice = () => {
  const device = window.location.hash.slice(1);
  if (device) {
    history.replaceState(null, '', window.location.pathname);
    sessionStorage.setItem(pendingKey, device);
  }
  const id = sessionStorage.getItem(pendingKey);
  return id && /^[a-f0-9]{64}$/.test(id) ? id : null;
};

export default function ConnectInbox() {
  usePageTitle('Connect Inbox');
  const [device] = useState(pendingDevice);
  const [status, setStatus] = useState<'ready' | 'error' | 'done'>('ready');
  const { data: session, isPending } = auth.useSession();
  const user = sessionUsername(session?.user);
  const code = device?.slice(0, 8).toUpperCase();
  const connect = async () => {
    try {
      const result = await fetch('/api/inbox/connect', {
        body: JSON.stringify({ device }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      if (result.ok) {
        sessionStorage.removeItem(pendingKey);
        setStatus('done');
        return;
      }
    } catch {
      // The user can retry after a network failure.
    }
    setStatus('error');
  };
  return (
    <main className="codiff-status-page">
      <section className="codiff-status">
        {!device || !code ? (
          <strong>Open this link from Codiff.</strong>
        ) : status === 'done' ? (
          <strong>Inbox connected. Return to Codiff.</strong>
        ) : isPending ? (
          <Thinking />
        ) : !session?.user ? (
          <>
            <strong>Connect Codiff Inbox</strong>
            <Button action={signInWithGitHub}>Sign in with GitHub</Button>
          </>
        ) : (
          <>
            <strong>Connect Codiff Inbox{user ? ' as @' + user : ''}?</strong>
            <p>
              This device can check for updates to repositories you can access through the GitHub
              App.
            </p>
            <strong>
              <code>
                {code.slice(0, 4)}-{code.slice(4)}
              </code>
            </strong>
            <p>Only connect if this code matches the one on your device.</p>
            <Button action={connect}>Connect device</Button>
            {window.location.hostname === 'codiff.dev' && (
              <a
                href="https://github.com/apps/codiff-app/installations/new"
                rel="noreferrer"
                target="_blank"
              >
                Install Codiff on selected repositories
              </a>
            )}
            {status === 'error' && (
              <p role="alert">Couldn’t link this device. Start again in Codiff.</p>
            )}
          </>
        )}
      </section>
    </main>
  );
}
