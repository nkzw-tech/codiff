import type { CSSProperties } from 'react';

export function PlanCommentButton({
  label,
  left,
  onClick,
  top,
  width,
  workspace,
}: {
  label: string;
  left: number;
  onClick: () => void;
  top: number;
  width: number;
  workspace: HTMLElement | null;
}) {
  const title = `Comment on ${label.toLowerCase()}`;
  return (
    <div
      className="plan-comment-affordance"
      data-markdown-comment-button=""
      onPointerLeave={(event) => {
        const editor = workspace?.querySelector('.codiff-plan-editor .codiff-markdown-content');
        const destination = event.nativeEvent.relatedTarget;
        if (
          editor &&
          !(destination && 'nodeType' in destination && editor.contains(destination as Node))
        ) {
          // The editor keeps the hovered block when the pointer crosses to this button.
          // Finish that leave in the editor so later selection updates cannot restore it.
          editor.dispatchEvent(new MouseEvent('pointerleave'));
        }
      }}
      style={
        {
          '--plan-comment-left': `${left}px`,
          '--plan-comment-top': `${top}px`,
          '--plan-comment-width': `${width}px`,
        } as CSSProperties
      }
    >
      <button
        aria-label={title}
        className="plan-comment-add"
        onClick={onClick}
        onPointerDown={(event) => event.preventDefault()}
        title={title}
        type="button"
      >
        +
      </button>
    </div>
  );
}
