import { Button } from '@nkzw/codiff-core/react';
import { errorMessage } from './utils.ts';

export default function ViewerError({
  detail,
  onRetry,
  title,
}: {
  detail?: unknown;
  onRetry?: () => void;
  title: string;
}) {
  return (
    <main className="codiff-web-viewer-error">
      <strong>{title}</strong>
      {detail === undefined ? null : <p>{errorMessage(detail)}</p>}
      {onRetry && (
        <Button onClick={onRetry} type="button">
          Retry
        </Button>
      )}
    </main>
  );
}
