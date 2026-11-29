/**
 * Binary max-heap. The scheduler keeps ready steps here, keyed by critical-path rank, so the
 * most urgent step is always popped in O(log n).
 */
export class MaxHeap<T> {
  private items: T[] = [];
  private higher: (a: T, b: T) => boolean;

  /** `higher(a, b)` must return true when `a` should be popped before `b`. */
  constructor(higher: (a: T, b: T) => boolean) {
    this.higher = higher;
  }

  /** Number of queued items. */
  get size(): number {
    return this.items.length;
  }

  /** Inserts an item and sifts it up to its place. */
  push(item: T): void {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.higher(a[i]!, a[p]!)) break;
      [a[i], a[p]] = [a[p]!, a[i]!];
      i = p;
    }
  }

  /** Removes and returns the highest-priority item, or undefined when empty. */
  pop(): T | undefined {
    const a = this.items;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.higher(a[l]!, a[m]!)) m = l;
        if (r < a.length && this.higher(a[r]!, a[m]!)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m]!, a[i]!];
        i = m;
      }
    }
    return top;
  }

  /** Drops every queued item (used on cancellation). */
  clear(): void {
    this.items = [];
  }
}
