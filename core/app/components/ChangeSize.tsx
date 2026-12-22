import { Fragment, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProductionSummary } from '../../lib/diff-summary.ts';
import { formatLineCountNumber as format } from '../../lib/diff.ts';

type Counts = { additions: number; deletions: number };
type Props = { compact?: boolean; production?: ProductionSummary; total?: Counts };

const volume = ({ additions, deletions }: Counts) => additions + deletions;
const fileCount = (n: number, more = false) =>
  format(n) + (more ? ' more' : '') + (n === 1 ? ' file' : ' files');
const thresholds = [1, 10, 100, 1000, 10_000, 100_000];

function Matrix({ detailed, production, total }: Props & { detailed?: boolean }) {
  return (
    <span className="change-matrix">
      <span>Lines</span>
      <span>Changed</span>
      {detailed && (
        <>
          <span>Added</span>
          <span>Removed</span>
        </>
      )}
      <span>Net</span>
      {(
        [
          ['Total', total],
          ['Prod', production],
        ] as const
      ).map(([label, counts]) => {
        const net = counts ? counts.additions - counts.deletions : 0;
        return (
          <Fragment key={label}>
            <span className="change-row-label">{label}</span>
            <b>{counts ? format(volume(counts)) : '—'}</b>
            {detailed && (
              <>
                <b className="codiff-line-count-added">
                  {counts ? '+' + format(counts.additions) : '—'}
                </b>
                <b className="codiff-line-count-deleted">
                  {counts ? '−' + format(counts.deletions) : '—'}
                </b>
              </>
            )}
            <b
              className={
                net > 0
                  ? 'codiff-line-count-added'
                  : net < 0
                    ? 'codiff-line-count-deleted'
                    : undefined
              }
            >
              {counts ? (net > 0 ? '+' : net < 0 ? '−' : '') + format(Math.abs(net)) : '—'}
            </b>
          </Fragment>
        );
      })}
    </span>
  );
}

function Breakdown({
  anchor,
  close,
  id,
  production,
  total,
}: Props & { anchor: DOMRect; close: () => void; id: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    const { height, width } = box.getBoundingClientRect();
    const below = anchor.bottom + 8;
    const top = below + height <= window.innerHeight - 8 ? below : anchor.top - height - 8;
    box.style.left =
      Math.max(8, Math.min(window.innerWidth - width - 8, anchor.right - width)) + 'px';
    box.style.top = Math.max(8, top) + 'px';
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('keydown', dismiss);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('keydown', dismiss);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [anchor, close]);
  return createPortal(
    <div className="change-breakdown" id={id} ref={ref} role="tooltip">
      <Matrix detailed production={production} total={total} />
      {production && production.files > 0 && (
        <div className="change-files">
          <div>
            <strong>Production</strong>
            <span>{fileCount(production.files)}</span>
          </div>
          {production.largest.map(({ changed, path }) => (
            <div key={path}>
              <code>{path}</code>
              <i>
                <i style={{ width: (100 * changed) / Math.max(1, volume(production)) + '%' }} />
              </i>
              <b>{format(changed)}</b>
            </div>
          ))}
          {production.files > production.largest.length && (
            <span>+{fileCount(production.files - production.largest.length, true)}</span>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}

export function ChangeSize({ compact, production, total }: Props) {
  const [anchor, setAnchor] = useState<DOMRect>();
  const id = useId();
  const close = () => setAnchor(undefined);
  return (
    <span
      aria-describedby={anchor ? id : undefined}
      aria-label="Changed lines"
      className="change-size"
      onBlur={close}
      onFocus={(e) => setAnchor(e.currentTarget.getBoundingClientRect())}
      onMouseEnter={(e) => total && setAnchor(e.currentTarget.getBoundingClientRect())}
      onMouseLeave={close}
      role="group"
      tabIndex={total ? 0 : undefined}
    >
      {compact && total ? (
        <>
          <span>
            <b>{format(volume(total))}</b> total
          </span>
          <span>
            <b>{production ? format(volume(production)) : '—'}</b> prod
            {production && (
              <>
                <span> in {fileCount(production.files)}</span>
                <span aria-hidden className="change-scale">
                  {thresholds.map((n) => (
                    <i data-active={volume(production) >= n} key={n} />
                  ))}
                </span>
              </>
            )}
          </span>
        </>
      ) : (
        <Matrix production={production} total={total} />
      )}
      {anchor && total && (
        <Breakdown anchor={anchor} close={close} id={id} production={production} total={total} />
      )}
    </span>
  );
}
