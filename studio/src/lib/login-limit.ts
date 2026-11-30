// Slows down password guessing. It is kept in memory, so each Studio process
// counts separately: keep Studio behind a network restriction as well.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_CLIENT = 10;
const MAX_TOTAL = 100;
const MAX_CLIENTS = 5000;

interface Window {
  count: number;
  resetAt: number;
}

export function createLoginLimiter() {
  const clients = new Map<string, Window>();
  let total: Window = { count: 0, resetAt: 0 };

  const live = (w: Window | undefined, now: number): Window =>
    w && w.resetAt > now ? w : { count: 0, resetAt: now + WINDOW_MS };

  return {
    /** Counts this attempt before the password is checked. */
    allow(client: string, now = Date.now()): boolean {
      total = live(total, now);
      if (clients.size >= MAX_CLIENTS) {
        for (const [key, w] of clients) if (w.resetAt <= now) clients.delete(key);
        if (clients.size >= MAX_CLIENTS && !clients.has(client)) return false;
      }
      const mine = live(clients.get(client), now);
      if (mine.count >= MAX_PER_CLIENT || total.count >= MAX_TOTAL) return false;
      mine.count += 1;
      total.count += 1;
      clients.set(client, mine);
      return true;
    },
    /** A correct password gives its attempt back. */
    succeeded(client: string): void {
      const mine = clients.get(client);
      if (mine) total.count = Math.max(0, total.count - mine.count);
      clients.delete(client);
    },
  };
}
