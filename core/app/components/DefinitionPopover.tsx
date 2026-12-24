import { Popover, Tooltip } from '@nkzw/design';
import { ArrowSquareOutIcon as ArrowSquareOut } from '@phosphor-icons/react/ArrowSquareOut';
import { CrosshairSimpleIcon as CrosshairSimple } from '@phosphor-icons/react/CrosshairSimple';
import { ProhibitIcon as Prohibit } from '@phosphor-icons/react/Prohibit';
import { XIcon as X } from '@phosphor-icons/react/X';
import type { DefinitionCandidate, DefinitionSearchResult } from '../../types.ts';

export function DefinitionPopover({
  anchor,
  getDestination,
  identifier,
  onClose,
  onOpen,
  result,
}: {
  anchor: { x: number; y: number };
  getDestination: (candidate: DefinitionCandidate) => 'diff' | 'editor' | 'unavailable';
  identifier: string;
  onClose: () => void;
  onOpen: (candidate: DefinitionCandidate) => void;
  result: DefinitionSearchResult | null;
}) {
  return (
    <Popover
      anchor={new DOMRect(anchor.x, anchor.y)}
      className="definition-popover"
      label={`Definitions for ${identifier}`}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
    >
      <div className="definition-popover-header">
        <span>
          Definition of <code>{identifier}</code>
        </span>
        <button aria-label="Close definition results" onClick={onClose} type="button">
          <X size={14} />
        </button>
      </div>
      {!result ? (
        <div className="definition-popover-message">Searching…</div>
      ) : result.status === 'unavailable' ? (
        <div className="definition-popover-message">{result.reason}</div>
      ) : result.candidates.length === 0 ? (
        <div className="definition-popover-message">No likely definitions found.</div>
      ) : (
        <div className="definition-popover-results">
          {result.candidates.map((candidate) => {
            const destination = getDestination(candidate);
            const destinationLabel =
              destination === 'diff'
                ? 'Jump within diff'
                : destination === 'editor'
                  ? 'Open in editor'
                  : 'Unavailable outside this historical diff';
            return (
              <button
                className="definition-popover-result"
                disabled={destination === 'unavailable'}
                key={`${candidate.path}:${candidate.lineNumber}`}
                onClick={() => onOpen(candidate)}
                type="button"
              >
                <span className="definition-popover-location">
                  {candidate.path}:{candidate.lineNumber}
                  <span className="definition-popover-meta">
                    <span>{candidate.kind}</span>
                    <Tooltip content={destinationLabel}>
                      <span
                        aria-label={destinationLabel}
                        className="definition-popover-destination"
                        role="img"
                      >
                        {destination === 'diff' ? (
                          <CrosshairSimple aria-hidden="true" size={13} />
                        ) : destination === 'editor' ? (
                          <ArrowSquareOut aria-hidden="true" size={13} />
                        ) : (
                          <Prohibit aria-hidden="true" size={13} />
                        )}
                      </span>
                    </Tooltip>
                  </span>
                </span>
                <code>{candidate.line}</code>
              </button>
            );
          })}
        </div>
      )}
    </Popover>
  );
}
