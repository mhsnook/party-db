// Which write POSTs the server has not answered yet. A write leaves this set on any
// answer, a rejection included, or when its POST fails: from then on, closing the
// page can't change whether it commits. Waiting for the row to stream back is
// settlement, and lives in SeqTracker.

export class PendingWrites {
  // each entry resolves, never rejects, once its POST has left the set
  private posts = new Set<Promise<void>>()
  private listeners = new Set<(count: number) => void>()

  count(): number {
    return this.posts.size
  }

  track(post: Promise<unknown>): void {
    const answered = () => {
      this.posts.delete(entry)
      this.notify()
    }
    const entry = post.then(answered, answered)
    this.posts.add(entry)
    this.notify()
  }

  // Covers the writes sent before this call and no later ones, so an app that never
  // stops writing still gets an answer.
  async whenIdle(): Promise<void> {
    await Promise.all(this.posts)
  }

  onChange(listener: (count: number) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.posts.size)
      } catch (error) {
        // rethrown on a later tick: thrown here, it would fail a write whose POST
        // is already out
        queueMicrotask(() => {
          throw error
        })
      }
    }
  }
}
