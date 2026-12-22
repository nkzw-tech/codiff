import type { ReviewSummaryDraft, StoredReviewDraft } from '../../types.ts';

type Draft = ReviewSummaryDraft | StoredReviewDraft;

// One writer per open editor and draft ID. Tiptap updates, focus switches and
// deferred blurs can all run before React commits. Only a successful synchronous
// write advances the expected body. A conflicting write must never rebase itself
// on an unseen edit from another window or the terminal.
export class ReviewDraftWriter {
  readonly scope: string;
  readonly id: string;
  #saved: Draft | null;

  constructor(scope: string, id: string, initial?: Draft | null) {
    this.scope = scope;
    this.id = id;
    this.#saved = initial?.body.trim() ? initial : null;
  }

  get saved() {
    return this.#saved;
  }

  write(edit: Omit<ReviewSummaryDraft, 'id'> | Omit<StoredReviewDraft, 'id'>) {
    const next = edit.body.trim() ? { ...edit, id: this.id } : null;
    window.codiff.changeReviewDraft!(this.scope, this.id, this.#saved?.body ?? null, next);
    this.#saved = next;
    return next;
  }
}
