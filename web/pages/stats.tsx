import PageSuspense from '../src/PageSuspense.tsx';
import StatsPage from '../src/sharing/StatsPage.tsx';
import SiteShell from '../src/SiteShell.tsx';

export default function Page() {
  return (
    <SiteShell>
      <PageSuspense>
        <StatsPage />
      </PageSuspense>
    </SiteShell>
  );
}
