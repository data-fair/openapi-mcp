/** How long an idle form session lives, sliding at each call. */
const DEFAULT_TTL_MS = 30 * 60 * 1000
/** Expired sessions are swept at most this often, on a call: no timer keeps the process alive. */
const SWEEP_EVERY_MS = 60 * 1000
/** How long a dropped session with unsaved edits is remembered, to tell the agent that comes back. */
const LOST_MEMORY_MS = 24 * 60 * 60 * 1000

export interface FormSessionsOptions {
  /** sliding lifetime of an idle session, 30 minutes by default */
  ttlMs?: number
  /** clock, for tests */
  now?: () => number
}

/** A session, and whether the edits of the session it replaces were lost. */
export interface ResumedSession {
  session: any
  /** set on the first call on a session opened again after one with unsaved edits was dropped */
  lostEdits?: string
}

/**
 * The form sessions of the editor tools, owned by the caller of `load`. Each load has its own
 * by default; a server that rebuilds the tools of one document when it changes passes the same
 * one to every build, so that an agent's unsaved edits survive the rebuild. Never share one
 * between loads that carry different credentials: a session keeps the fetch of the load that
 * opened it.
 */
export class FormSessions {
  private store: any
  private readonly ttlMs: number
  private readonly now: () => number
  private lastSweep: number
  /** keys of sessions dropped with unsaved edits, and when */
  private readonly lost = new Map<string, number>()

  constructor (options: FormSessionsOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.now = options.now ?? Date.now
    this.lastSweep = this.now()
  }

  /** How many sessions are open. */
  get size (): number {
    return this.store?.size ?? 0
  }

  /** The session of a key, opened by `factory` when there is none. */
  async resume (key: string, factory: () => Promise<any>): Promise<ResumedSession> {
    const store = await this.ensureStore()
    if (this.now() - this.lastSweep >= SWEEP_EVERY_MS) this.sweep()
    // read first: an expired session is evicted here, and remembered if it had unsaved edits
    const existing = store.get(key)
    if (existing !== undefined) return { session: existing }
    let opened = false
    const session = await store.getOrCreate(key, async () => {
      opened = true
      return await factory()
    })
    const lostAt = opened ? this.lost.get(key) : undefined
    if (lostAt === undefined) return { session }
    this.lost.delete(key)
    return { session, lostEdits: `The unsaved edits of this form were lost: its session was dropped after ${Math.round(this.ttlMs / 60000)} minutes without a call, and this one starts again from the saved copy. Redo the edits you had not saved (form_getData shows what the form holds now).` }
  }

  /** Drop the expired sessions, closing them, and forget old losses. */
  sweep (): number {
    this.lastSweep = this.now()
    for (const [key, at] of this.lost) if (this.lastSweep - at > LOST_MEMORY_MS) this.lost.delete(key)
    return this.store ? this.store.sweep() : 0
  }

  private async ensureStore (): Promise<any> {
    if (this.store) return this.store
    const { createSessionStore } = await import('@json-layout/agents')
    this.store ??= createSessionStore<any>({
      ttlMs: this.ttlMs,
      now: this.now,
      onEvict: (key: string, session: any) => {
        if (session?.modified) this.lost.set(key, this.now())
        session?.close?.()
      }
    })
    return this.store
  }
}

/** The form sessions to pass to every load of one document, so that its rebuilds resume them. */
export function createFormSessions (options?: FormSessionsOptions): FormSessions {
  return new FormSessions(options)
}
