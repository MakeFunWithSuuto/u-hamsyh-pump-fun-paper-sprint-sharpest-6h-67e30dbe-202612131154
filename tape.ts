// Per-coin memory of the trade tape: a short rolling window of prints for flow
// statistics, and each wallet's lifetime net SOL for holder concentration.

const LAMPORTS = 1e9;
const KEEP_SLOTS = 35;

interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

export interface Flow {
  /** Distinct buying wallets in the short window. */
  buyers: number;
  /** Buy SOL minus sell SOL in the short window. */
  net: number;
  /** (buys - sells) / (buys + sells) over the long window, in [-1, 1]. */
  imbalance: number;
}

export class CoinTape {
  createdSlot: number | null = null;
  entries = 0;
  lastExitSlot = -1e9;
  private prints: Print[] = [];
  private bought = new Map<string, number>();
  private sold = new Map<string, number>();
  private positiveNet = 0;

  record(slot: number, isBuy: boolean, lamports: string, user: string): void {
    const sol = Number(lamports) / LAMPORTS;
    this.prints.push({ slot, isBuy, sol, user });
    const before = this.netOf(user);
    const book = isBuy ? this.bought : this.sold;
    book.set(user, (book.get(user) ?? 0) + sol);
    this.positiveNet += this.netOf(user) - before;
  }

  prune(now: number): void {
    let cut = 0;
    while (cut < this.prints.length && this.prints[cut]!.slot <= now - KEEP_SLOTS) cut++;
    if (cut > 0) this.prints.splice(0, cut);
  }

  flow(now: number, shortSlots: number, longSlots: number): Flow {
    const users = new Set<string>();
    let bShort = 0;
    let sShort = 0;
    let bLong = 0;
    let sLong = 0;
    for (let i = this.prints.length - 1; i >= 0; i--) {
      const p = this.prints[i]!;
      if (p.slot <= now - longSlots) break;
      const recent = p.slot > now - shortSlots;
      if (p.isBuy) {
        bLong += p.sol;
        if (recent) {
          bShort += p.sol;
          users.add(p.user);
        }
      } else {
        sLong += p.sol;
        if (recent) sShort += p.sol;
      }
    }
    const total = bLong + sLong;
    return {
      buyers: users.size,
      net: bShort - sShort,
      imbalance: total > 0 ? (bLong - sLong) / total : 0,
    };
  }

  /** Largest single wallet's share of all wallets' positive net SOL. */
  topHolderShare(): number {
    if (this.positiveNet <= 0) return 0;
    let top = 0;
    for (const user of this.bought.keys()) top = Math.max(top, this.netOf(user));
    return top / this.positiveNet;
  }

  private netOf(user: string): number {
    return Math.max(0, (this.bought.get(user) ?? 0) - (this.sold.get(user) ?? 0));
  }
}
