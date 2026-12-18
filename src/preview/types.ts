/** the paths `summary.defaultsStored` lists at most */
export const PREVIEW_MAX_DEFAULT_PATHS = 10

export interface ChangePreview {
  /**
   * `destructive`: the form's write declares destructiveHint (a save publishes, deletes or cannot be undone).
   * `creates`: set for every call of a create form (no readOperation); its persisting preview is the new record against the empty document.
   */
  target: { title?: string, label?: string, draft?: boolean, creates?: boolean, destructive?: boolean }
  summary: {
    fields: { changed: number, added: number, removed: number }
    lines: { added: number, removed: number, unchanged: number }
    noChange: boolean
    /** the call may store its change; false only for a form call that cannot store in any session state */
    persists: boolean
    /** only when a live read is declared */
    equalsLive?: boolean
    /** the call saves, and the session held earlier unsaved edits: they are in the change */
    unsavedIncluded?: boolean
    /**
     * form previews that persist: schema defaults the form fills that the stored document lacks,
     * which the save writes for the first time without them being in `changes`; data paths, the
     * first PREVIEW_MAX_DEFAULT_PATHS of `count`. Absent when there is none.
     */
    defaultsStored?: { count: number, paths: string[] }
  }
  changes: Change[]
  /** the list or one of its entries was capped */
  cut: boolean
  /** form previews only: opaque token of the session state, sent back in the call's _meta["data-fair/preview-revision"] */
  revision?: string
}

export type Change =
  | { path: string, title?: string, kind: 'text', lines: { op: '+' | '-', text: string }[], unchanged: number, cut?: true }
  | { path: string, title?: string, kind: 'value', before?: unknown, after?: unknown, cut?: true } // no `before`: added; no `after`: removed
  | { path: string, title?: string, kind: 'items', added: unknown[], removed: unknown[], unchanged: number, cut?: true }
