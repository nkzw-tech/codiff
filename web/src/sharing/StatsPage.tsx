import type { ShareStats, ShareStatsDay } from '@nkzw/codiff-service/views';
import { Box, Button, Shimmer } from '@nkzw/design';
import { LineChart } from '@nkzw/design/charts';
import { Suspense } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { type ViewRef, useFateClient, useRequest, useView, useViews, view } from 'react-fate';
import { usePageTitle } from './utils.ts';

const ShareStatsDayView = view<ShareStatsDay>()({
  date: true,
  id: true,
  walkthroughs: true,
});

const ShareStatsView = view<ShareStats>()({
  days: ShareStatsDayView,
  id: true,
  totalWalkthroughs: true,
});

const date = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

const StatsContent = ({ stats: statsRef }: { stats: ViewRef<'ShareStats'> }) => {
  const stats = useView(ShareStatsView, statsRef);
  const days = useViews(ShareStatsDayView, stats.days);

  return (
    <main className="codiff-web-page codiff-web-stats">
      <h1>Codiff usage</h1>
      <section>
        <p>Walkthroughs shared</p>
        <strong className="codiff-web-total">{stats.totalWalkthroughs.toLocaleString()}</strong>
      </section>
      {days.some((day) => day.walkthroughs > 0) ? (
        <LineChart
          labels={days.map(({ date: day }) => date.format(new Date(day + 'T00:00:00Z')))}
          series={[{ name: 'Shares', values: days.map((day) => day.walkthroughs) }]}
          title="Daily shares over the last 7 days"
        />
      ) : (
        <Box>No walkthroughs shared in the last 7 days.</Box>
      )}
    </main>
  );
};

const StatsRequest = () => {
  const { sharingStats } = useRequest({
    sharingStats: {
      view: ShareStatsView,
    },
  });

  return sharingStats ? <StatsContent stats={sharingStats} /> : null;
};

const StatsLoading = () => (
  <main className="codiff-web-page codiff-web-stats">
    <Shimmer>
      <Box className="codiff-web-stats-loading" role="status">
        Loading usage…
      </Box>
    </Shimmer>
  </main>
);

export default function StatsPage() {
  usePageTitle('Usage');
  const client = useFateClient();

  return (
    <ErrorBoundary
      fallbackRender={({ resetErrorBoundary }) => (
        <main className="codiff-web-page codiff-web-stats">
          <p role="alert">Unable to load sharing statistics.</p>
          <Button onClick={() => resetErrorBoundary()} type="button">
            Retry
          </Button>
        </main>
      )}
      onReset={() => client.clearFailedReads()}
    >
      <Suspense fallback={<StatsLoading />}>
        <StatsRequest />
      </Suspense>
    </ErrorBoundary>
  );
}
