/**
 * Scribe "Record now", browser side (docs/meetings.md): the recorder's pieces are sent to the server while the meeting
 * is recorded. Every piece stays in this tab until the server says it has it, so a dropped connection loses nothing:
 * sending is retried (waiting longer each time, at once when the browser is online again) and, before the note is
 * written, the server is asked which pieces it has and the rest are sent again.
 *
 * No DOM or MediaRecorder in here, so it is tested with a stand-in fetch.
 */
export interface LiveState {
  /** Pieces the recorder has made. */
  made: number;
  /** Pieces the server has confirmed. */
  sent: number;
  /** True while a send is failing and being retried. */
  offline: boolean;
  /** A refusal that retrying can't fix (the recording was finished elsewhere, the size limit). */
  fatal: string;
}

export interface LiveSenderOpts {
  sessionId: string;
  fetch?: typeof fetch;
  onState?: (s: LiveState) => void;
  /** Wait before retry number `attempt` (1-based), in ms. Tests pass 0. */
  backoff?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultBackoff = (attempt: number) => Math.min(15_000, 500 * 2 ** Math.min(attempt, 5));

export class LiveSender {
  /** Pieces waiting to be confirmed. */
  private readonly pieces = new Map<number, Blob>();
  /** Every piece, kept until the note is started (an hour at 64 kbit/s is about 29 MB), so any can be sent again. */
  private readonly kept = new Map<number, Blob>();
  private readonly done = new Set<number>();
  private made = 0;
  private running: Promise<void> | null = null;
  private offline = false;
  private fatal = "";
  private stopped = false;
  private wake: (() => void) | null = null;
  private readonly f: typeof fetch;
  private readonly base: string;

  constructor(private readonly o: LiveSenderOpts) {
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.base = `/api/scribe/live/${o.sessionId}`;
  }

  get state(): LiveState {
    return { made: this.made, sent: this.done.size, offline: this.offline, fatal: this.fatal };
  }

  private emit() {
    this.o.onState?.(this.state);
  }

  /** A new piece from the recorder: numbered in the order made, sent in the background. */
  add(piece: Blob): number {
    const n = this.made++;
    this.pieces.set(n, piece);
    this.kept.set(n, piece);
    this.emit();
    this.pump();
    return n;
  }

  /** The connection is back (the browser's "online" event): retry now instead of waiting out the pause. */
  nudge() {
    this.wake?.();
    this.pump();
  }

  /** Stop sending (the recording was thrown away). */
  stop() {
    this.stopped = true;
    this.wake?.();
  }

  private pump() {
    if (this.running || this.stopped || this.fatal) return;
    this.running = this.drain().finally(() => {
      this.running = null;
    });
  }

  private async pause(attempt: number) {
    const ms = (this.o.backoff ?? defaultBackoff)(attempt);
    const sleep = this.o.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t)));
    await Promise.race([
      sleep(ms),
      new Promise<void>((r) => {
        this.wake = r;
      }),
    ]);
    this.wake = null;
  }

  private async drain() {
    let attempt = 0;
    while (!this.stopped && !this.fatal) {
      const n = [...this.pieces.keys()].sort((a, b) => a - b)[0];
      if (n === undefined) return;
      const piece = this.pieces.get(n)!;
      let res: Response | null = null;
      try {
        res = await this.f(`${this.base}/pieces/${n}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: piece,
        });
      } catch {
        res = null;
      }
      if (res?.ok) {
        this.pieces.delete(n);
        this.done.add(n);
        attempt = 0;
        if (this.offline) this.offline = false;
        this.emit();
        continue;
      }
      // 4xx other than a timeout or "slow down" will not get better by trying again.
      if (res && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        const body = await res.json().catch(() => ({}));
        this.fatal = body.error ?? `The server refused the recording (${res.status})`;
        this.emit();
        return;
      }
      attempt++;
      if (!this.offline) {
        this.offline = true;
        this.emit();
      }
      await this.pause(attempt);
    }
  }

  /** Wait until every piece made so far is confirmed, or `ms` passed. True when all are in. */
  async flush(ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      if (this.fatal) return false;
      if (this.pieces.size === 0) return true;
      if (Date.now() >= until) return false;
      this.pump();
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * Stop: ask the server to write the note. If it says pieces are missing (it lost some, or they never arrived), they
   * are sent again from this tab and it is asked once more. Returns the note; throws with a plain message otherwise.
   */
  async finish(ms = 120_000): Promise<{ note: { id: string } }> {
    for (let round = 0; round < 4; round++) {
      if (!(await this.flush(ms)))
        throw new Error(
          this.fatal ||
            "Part of the recording has not reached the server yet. It is kept in this tab: check the connection and try again.",
        );
      let res: Response;
      try {
        res = await this.f(`${this.base}/finish`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ count: this.made }),
        });
      } catch {
        throw new Error("The server could not be reached. The recording is kept in this tab: try again.");
      }
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        this.kept.clear();
        return body;
      }
      if (res.status === 409 && body.code === "missing" && Array.isArray(body.missing)) {
        for (const n of body.missing as number[]) {
          const piece = this.kept.get(n);
          if (!piece) throw new Error("Part of the recording was lost. Try again or record again.");
          this.pieces.set(n, piece);
          this.done.delete(n);
        }
        this.emit();
        continue;
      }
      throw new Error(body.error ?? `The note could not be started (${res.status})`);
    }
    throw new Error("The recording could not be completed. It is kept in this tab: try again.");
  }
}
