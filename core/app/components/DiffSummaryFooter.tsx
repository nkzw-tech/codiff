import { useMemo, type ReactNode } from 'react';
import { getDiffSummary } from '../../lib/diff-summary.ts';
import type { ChangedFile } from '../../types.ts';
import { ChangeSize } from './ChangeSize.tsx';

export function DiffSummaryFooter({
  children,
  files,
  loading = false,
  showWhitespace,
}: {
  children?: ReactNode;
  files: ReadonlyArray<ChangedFile>;
  loading?: boolean;
  showWhitespace: boolean;
}) {
  const {
    categories: { prod },
    total,
  } = useMemo(
    () => getDiffSummary(loading ? [] : files, showWhitespace),
    [files, loading, showWhitespace],
  );
  return (
    <div aria-busy={loading || undefined} className="sidebar-summary-footer">
      <ChangeSize
        production={total.countable ? prod : undefined}
        total={total.countable ? total : undefined}
      />
      {children}
    </div>
  );
}
