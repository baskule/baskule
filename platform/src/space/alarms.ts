const owners = ["space", "agent", "usage", "jobs", "attachments"] as const;

/** A DO has one physical alarm. Persist each runtime's deadline so neither can cancel the other's work. */
export class SpaceAlarms {
  constructor(private storage: DurableObjectStorage) {}
  private key(owner: string) { return `baskule:alarm:${owner}`; }
  private claim(owner: string) { return `baskule:alarm-running:${owner}`; }
  async get(owner: string): Promise<number | null> { return await this.storage.get<number>(this.key(owner)) ?? null; }
  set(owner: string, time: number | Date) {
    return this.update(owner, Number(time), false);
  }
  schedule(owner: string, time: number) {
    return this.update(owner, time, true);
  }
  private update(owner: string, time: number, earlierOnly: boolean) {
    return this.storage.transaction(async txn => {
      const current = await txn.get<number>(this.key(owner));
      if (current === time || (earlierOnly && current !== undefined && current < time)) return;
      await txn.put(this.key(owner), time);
      await this.flush(txn);
    });
  }
  clear(owner: string) {
    return this.storage.transaction(async txn => {
      await txn.delete([this.key(owner), this.claim(owner)]);
      await this.flush(txn);
    });
  }
  private async flush(txn: DurableObjectTransaction) {
    const [deadlines, claims, current] = await Promise.all([
      Promise.all(owners.map(owner => txn.get<number>(this.key(owner)))),
      Promise.all(owners.map(owner => txn.get(this.claim(owner)))),
      txn.getAlarm(),
    ]);
    const live = deadlines.filter((n): n is number => n !== undefined);
    const now = Date.now();
    if (claims.some(Boolean)) {
      live.push(current !== null && current > now ? Math.min(current, now + 5_000) : now + 5_000);
    }
    const next = live.length ? Math.max(now + 1, Math.min(...live)) : null;
    if (next === current) return;
    if (next === null) await txn.deleteAlarm();
    else await txn.setAlarm(next);
  }
  due(claimSpace = true): Promise<string[]> {
    return this.storage.transaction(async txn => {
      const due = [];
      const through = Date.now() + 1_000;
      for (const owner of owners) {
        const claimed = await txn.get(this.claim(owner));
        const deadline = await txn.get<number>(this.key(owner));
        if (!claimed && (deadline === undefined || deadline > through)) continue;
        // Socket and idle checks always run. Leave their deadline armed until they finish.
        if (owner === "space" && !claimSpace && !claimed) continue;
        due.push(owner);
        if (!claimed) await txn.put(this.claim(owner), true);
        if (deadline !== undefined && deadline <= through) await txn.delete(this.key(owner));
      }
      return due;
    });
  }
  complete(owners: string[]) {
    return this.storage.transaction(async txn => {
      if (owners.length) await txn.delete(owners.map(owner => this.claim(owner)));
      await this.flush(txn);
    });
  }
  forAgent(): DurableObjectStorage {
    const self = this;
    return new Proxy(this.storage, { get(target, property) {
      if (property === "getAlarm") return () => self.get("agent");
      if (property === "setAlarm") return (time: number | Date) => self.set("agent", time);
      if (property === "deleteAlarm") return () => self.clear("agent");
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }
}
