import { Thinking } from '@nkzw/codiff-core/react';
import type { UploadIntent } from '@nkzw/codiff-service/views';
import { Button } from '@nkzw/design';
import { useRouter } from '@void/react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { FateClient, type ViewRef, useFateClient, useView, useRequest, view } from 'react-fate';
import { createFateClient } from 'react-fate/client';
import { auth } from 'void/client/react';
import { errorMessage, signInWithGitHub, usePageTitle } from './utils.ts';

const UploadIntentView = view<UploadIntent>()({
  expiresAt: true,
  id: true,
  status: true,
  walkthroughSlug: true,
});

const requestFor = (code: string) => ({
  uploadIntentByCode: {
    args: { code },
    view: UploadIntentView,
  },
});

const Status = ({
  action,
  detail,
  title,
}: {
  action?: React.ReactNode;
  detail?: string;
  title?: string;
}) => (
  <main className="codiff-status-page">
    <section className="codiff-status">
      {title ? <strong>{title}</strong> : <Thinking />}
      {detail ? <p>{detail}</p> : null}
      {action}
    </section>
  </main>
);

const IntentStatus = ({
  code,
  uploadIntent: uploadIntentRef,
}: {
  code: string;
  uploadIntent: ViewRef<'UploadIntent'>;
}) => {
  const router = useRouter();
  const fate = useFateClient();
  const intent = useView(UploadIntentView, uploadIntentRef);
  const expiresAt = new Date(intent.expiresAt).getTime();
  const [expired, setExpired] = useState(() => expiresAt <= Date.now());

  useEffect(() => {
    if (intent.status === 'uploaded' && intent.walkthroughSlug) {
      void router.visit(
        { params: { slug: intent.walkthroughSlug }, pathname: '/w/[slug]' },
        { replace: true },
      );
    }
  }, [intent.status, intent.walkthroughSlug, router]);

  useEffect(() => {
    if (intent.status === 'uploaded' || expired) {
      return;
    }
    const controller = new AbortController();
    let timer: number;
    const schedule = () => {
      timer = window.setTimeout(poll, Math.max(0, Math.min(5000, expiresAt - Date.now())));
    };
    const poll = async () => {
      // Read once at expiry as an upload can finish between the last poll and the deadline.
      const finalRead = Date.now() >= expiresAt;
      await fate
        .request(requestFor(code), {
          signal: controller.signal,
          timeout: 10_000,
        })
        .catch(() => {});
      if (controller.signal.aborted) {
        return;
      }
      if (finalRead) {
        setExpired(true);
      } else {
        schedule();
      }
    };
    schedule();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [code, expired, expiresAt, fate, intent.status]);

  return expired ? (
    <Status detail="The share link expired." title="Share link expired" />
  ) : (
    <Status />
  );
};

const Screen = ({ code }: { code: string }) => {
  const { uploadIntentByCode } = useRequest(requestFor(code));
  return uploadIntentByCode ? (
    <IntentStatus code={code} uploadIntent={uploadIntentByCode} />
  ) : (
    <Status detail="The upload link is invalid or expired." title="Unable to authorize upload" />
  );
};

export default function ConnectPage({ code }: { code: string }) {
  usePageTitle('Authorize share');
  const secret = useRouter().query.get('secret');
  // Keep the upload header and cached intent out of subsequent client-side navigations.
  const uploadClient = useMemo(
    () =>
      secret
        ? createFateClient({
            headers: { 'x-codiff-upload-secret': secret },
            requestMode: 'network-only',
          })
        : null,
    [secret],
  );
  const { data: session, isPending } = auth.useSession();

  if (!uploadClient) {
    return (
      <Status detail="This share link is missing its secret." title="Unable to authorize upload" />
    );
  }
  if (isPending) {
    return <Status />;
  }
  if (!session?.user) {
    return (
      <Status
        action={
          <Button action={signInWithGitHub} className="codiff-status-action" type="button">
            Sign in with GitHub
          </Button>
        }
        detail="Sign in with GitHub to publish this share."
        title="Upload authorization required"
      />
    );
  }

  return (
    <ErrorBoundary
      fallbackRender={({ error, resetErrorBoundary }) => (
        <Status
          action={
            <Button onClick={() => resetErrorBoundary()} type="button">
              Retry
            </Button>
          }
          detail={errorMessage(error)}
          title="Unable to authorize upload"
        />
      )}
      onReset={() => uploadClient.clearFailedReads()}
      resetKeys={[code, secret, session.user.id]}
    >
      <FateClient client={uploadClient}>
        <Suspense fallback={<Status />}>
          <Screen code={code} />
        </Suspense>
      </FateClient>
    </ErrorBoundary>
  );
}
