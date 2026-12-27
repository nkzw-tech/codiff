import { Tooltip } from '@nkzw/design';
import { Fragment } from 'react';
import type { ProductionSummary } from '../../lib/diff-summary.ts';
import { formatLineCountNumber as format } from '../../lib/diff.ts';

type Counts = { additions: number; deletions: number };
type Props = { compact?: boolean; production?: ProductionSummary; total?: Counts };

const volume = ({ additions, deletions }: Counts) => additions + deletions;
const fileCount = (n: number, more = false) =>
  format(n) + (more ? ' more' : '') + (n === 1 ? ' file' : ' files');
const thresholds = [1, 10, 100, 1000, 10_000, 100_000];

function ProductionScale({ production }: { production: Counts }) {
  const changed = volume(production);
  return (
    <span aria-hidden className="change-scale">
      {thresholds.map((n) => (
        <i data-active={changed >= n} key={n} />
      ))}
    </span>
  );
}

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
            <span className="change-row-label">
              {label}
              {!detailed && label === 'Prod' && production && (
                <ProductionScale production={production} />
              )}
            </span>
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

function Breakdown({ production, total }: Props) {
  return (
    <>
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
    </>
  );
}

export function ChangeSize({ compact, production, total }: Props) {
  const trigger = (
    <span
      aria-label="Changed lines"
      className="change-size"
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
                <ProductionScale production={production} />
              </>
            )}
          </span>
        </>
      ) : (
        <Matrix production={production} total={total} />
      )}
    </span>
  );
  return (
    <Tooltip
      align="end"
      className="change-breakdown"
      content={<Breakdown production={production} total={total} />}
      delay={0}
      disabled={!total}
      side="bottom"
    >
      {trigger}
    </Tooltip>
  );
}
