// Storage for doorman: a small key/value interface over one table. Every item is { pk, sk, ...data }. `expires`
// (epoch seconds) is the table's TTL attribute. DynamoDB deletes expired items lazily (it can take days), so every
// read here also treats an expired item as gone.

export type Item = { pk: string; sk: string; expires?: number } & Record<string, unknown>;

/** A condition on an existing item's field, checked atomically with the write. */
export type Condition = { has: string } | { lacks: string } | { equals: { field: string; value: string } };

export interface Store {
  get(pk: string, sk: string): Promise<Item | undefined>;
  /** With ifAbsent, returns false (and writes nothing) when a live item already has this key. */
  put(item: Item, opts?: { ifAbsent?: boolean }): Promise<boolean>;
  /**
   * Sets these fields (undefined removes one) on an existing item. Returns false, writing nothing, if it's gone or
   * `cond` doesn't hold. Throws if `fields` is empty.
   */
  update(pk: string, sk: string, fields: Record<string, unknown>, cond?: Condition): Promise<boolean>;
  /**
   * Deletes an item and returns it, or returns undefined (deleting nothing) if it's gone or `cond` doesn't hold.
   * Of two concurrent conditional deletes, only one gets the item back.
   */
  delete(pk: string, sk: string, cond?: Condition): Promise<Item | undefined>;
  /** Every live item in a partition, in sort-key order. */
  query(pk: string): Promise<Item[]>;
  /** Atomic counter: adds `by` to `field` and returns the new value. `expires` is set only when the item is new. */
  add(pk: string, sk: string, field: string, by: number, expires: number): Promise<number>;
}

export const holds = (i: Item, cond: Condition | undefined) =>
  !cond ||
  ("has" in cond && i[cond.has] !== undefined) ||
  ("lacks" in cond && i[cond.lacks] === undefined) ||
  ("equals" in cond && i[cond.equals.field] === cond.equals.value);

export const isLive = (i: Item | undefined, nowMs: number): i is Item =>
  i !== undefined && (i.expires === undefined || i.expires * 1000 > nowMs);

/** An in-memory store, for tests and local development. Not shared between processes. */
export class MemoryStore implements Store {
  private items = new Map<string, Item>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private key = (pk: string, sk: string) => `${pk}\u0000${sk}`;
  // Check-and-write with no await in between, so ifAbsent and add are atomic like DynamoDB's conditional writes.
  private read = (pk: string, sk: string) => {
    const i = this.items.get(this.key(pk, sk));
    return isLive(i, this.now()) ? i : undefined;
  };

  async get(pk: string, sk: string) {
    const i = this.read(pk, sk);
    return i && structuredClone(i);
  }

  async put(item: Item, opts?: { ifAbsent?: boolean }) {
    if (opts?.ifAbsent && this.read(item.pk, item.sk)) return false;
    this.items.set(this.key(item.pk, item.sk), structuredClone(item));
    return true;
  }

  async update(pk: string, sk: string, fields: Record<string, unknown>, cond?: Condition) {
    if (Object.keys(fields).length === 0) throw new Error("update: no fields");
    const cur = this.read(pk, sk);
    if (!cur || !holds(cur, cond)) return false;
    const next: Item = { ...cur };
    for (const [k, v] of Object.entries(structuredClone(fields))) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    this.items.set(this.key(pk, sk), next);
    return true;
  }

  async delete(pk: string, sk: string, cond?: Condition) {
    const cur = this.read(pk, sk);
    if (!cur || !holds(cur, cond)) return undefined;
    this.items.delete(this.key(pk, sk));
    return structuredClone(cur);
  }

  async query(pk: string) {
    const out = [...this.items.values()]
      .filter((i) => i.pk === pk && isLive(i, this.now()))
      .sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
    return structuredClone(out);
  }

  async add(pk: string, sk: string, field: string, by: number, expires: number) {
    const cur = this.read(pk, sk);
    const next = Number(cur?.[field] ?? 0) + by;
    this.items.set(this.key(pk, sk), { ...(cur ?? { pk, sk, expires }), [field]: next });
    return next;
  }
}
