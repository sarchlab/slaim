/** When what failed, or need not be done all the time, is next to be done. What is not in here is due. */
export class Pauses {
  private until = new Map<string, { at: number; ms: number }>();

  isOver(key: string): boolean {
    return (this.until.get(key)?.at ?? 0) <= Date.now();
  }

  set(key: string, ms: number): void {
    this.until.set(key, { at: Date.now() + ms, ms: 0 });
  }

  /** Each in a row is twice as long as the one before, up to `most`. */
  longer(key: string, [first, most]: [number, number]): void {
    const ms = Math.min((this.until.get(key)?.ms ?? 0) * 2 || first, most);
    this.until.set(key, { at: Date.now() + ms, ms });
  }

  end(key: string): void {
    this.until.delete(key);
  }

  /** Ends all whose key begins with `prefix`. */
  endAll(prefix: string): void {
    for (const key of this.until.keys()) if (key.startsWith(prefix)) this.until.delete(key);
  }
}
