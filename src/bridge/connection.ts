import WebSocket from 'ws';

// Frames of the bridge protocol (ADR-022).
export interface BridgeHello {
  machine: string;
  runtime: string;
  runtime_version: string;
  bridge_version: string;
  api_key_in_use: boolean;
}

export interface BridgeWelcome {
  agent: { id: number; name: string; slug?: string };
  heartbeat_seconds: number;
  watchdog_seconds: number;
}

export interface StartTurn {
  run_id: number;
  prompt: string;
  resume_session: string;
  model: string;
}

export interface StopTurn {
  run_id: number;
  reason: string;
}

export interface TurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export interface TurnStatus {
  run_id: number;
  status: 'started' | 'finished' | 'failed';
  session_id?: string;
  result?: string;
  error?: string;
  model?: string;
  usage?: TurnUsage;
  cost_usd?: number;
  api_key_in_use?: boolean;
}

export interface BridgeHandlers {
  onWelcome?(welcome: BridgeWelcome): void;
  onStartTurn(frame: StartTurn): void;
  onStopTurn(frame: StopTurn): void;
  /** The connection dropped: the server already gave the turn back to the queue, so stop it. */
  onDisconnect(): void;
}

export interface BridgeConnectionOptions {
  url: string;
  apiKey: string;
  hello: BridgeHello;
  /** The --agent slug; the bridge stops if its key belongs to another agent. */
  agent?: string;
  handlers: BridgeHandlers;
  log?: (msg: string) => void;
  minDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}

// The server closes with these codes when reconnecting would only fail again.
const FATAL_ERRORS = new Set(['unauthorized', 'bad_hello', 'replaced']);
// The server pings every 30 s; three missed pings mean the network is gone.
const SILENCE_MS = 90_000;

interface Pending {
  seq: number;
  line: string;
}

/**
 * The bridge's link to the platform: it says hello, hands turns to the runtime, sends the CLI's lines
 * until the server acknowledges them, and reconnects with backoff until the server refuses it.
 */
export class BridgeConnection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = false;
  private finish!: (code: number) => void;
  private silence: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;

  private runId = 0;
  private seq = 0;
  private outbox: Pending[] = [];
  private acked = 0;
  private resent = false;

  constructor(private readonly opts: BridgeConnectionOptions) {}

  /** Connects and keeps the bridge up; resolves with the exit code once it can no longer run. */
  run(): Promise<number> {
    return new Promise((resolve) => {
      this.finish = (code) => {
        if (this.stopped) return;
        this.stopped = true;
        if (this.retry) clearTimeout(this.retry);
        this.clearSilence();
        this.ws?.close();
        resolve(code);
      };
      this.connect();
    });
  }

  close(): void {
    this.finish?.(0);
  }

  /** Sends one CLI line of the current turn; it stays in the outbox until acknowledged. */
  sendLine(runId: number, line: string): void {
    if (runId !== this.runId) return;
    const entry = { seq: ++this.seq, line };
    this.outbox.push(entry);
    this.sendEvent(entry);
  }

  sendStatus(status: TurnStatus): void {
    if (status.run_id !== this.runId) return;
    this.send({ type: 'turn_status', ...status });
    if (status.status !== 'started') this.endTurn();
  }

  private connect(): void {
    if (this.stopped) return;
    const log = this.opts.log ?? (() => {});
    const ws = new WebSocket(this.opts.url, { headers: { Authorization: `Bearer ${this.opts.apiKey}` } });
    this.ws = ws;
    let fatal = false;

    ws.on('open', () => {
      this.send({ type: 'hello', ...this.opts.hello });
      this.armSilence();
    });
    ws.on('ping', () => this.armSilence());
    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      if (code === 401 || code === 403) {
        fatal = true;
        log(`the platform refused the key (HTTP ${code}); check it is the agent's key with the bridge:connect scope`);
        this.finish(1);
      } else {
        log(`the platform answered HTTP ${code}`);
      }
      ws.terminate();
    });
    ws.on('message', (data) => {
      let frame: { type?: string } & Record<string, unknown>;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.armSilence();
      switch (frame.type) {
        case 'welcome':
          this.onWelcome(frame as unknown as BridgeWelcome);
          break;
        case 'start_turn':
          this.onStartTurn(frame as unknown as StartTurn);
          break;
        case 'stop_turn':
          if ((frame as unknown as StopTurn).run_id === this.runId) {
            this.endTurn();
            this.opts.handlers.onStopTurn(frame as unknown as StopTurn);
          }
          break;
        case 'ack':
          this.onAck(frame.run_id as number, frame.seq as number);
          break;
        case 'error':
          log(`the platform closed the bridge: ${frame.code}${frame.message ? ` (${frame.message})` : ''}`);
          if (FATAL_ERRORS.has(frame.code as string)) {
            fatal = true;
            this.finish(1);
          }
          break;
      }
    });
    ws.on('error', (err) => log(`connection error: ${err.message}`));
    ws.on('close', () => {
      this.clearSilence();
      if (this.ws === ws) this.ws = null;
      if (this.runId) {
        this.endTurn();
        this.opts.handlers.onDisconnect();
      }
      if (fatal || this.stopped) return;
      const delay = this.nextDelay();
      log(`disconnected; reconnecting in ${Math.round(delay / 1000)} s`);
      this.retry = setTimeout(() => this.connect(), delay);
    });
  }

  private onWelcome(w: BridgeWelcome): void {
    const want = this.opts.agent;
    if (want && w.agent?.slug && w.agent.slug.toLowerCase() !== want.toLowerCase()) {
      this.opts.log?.(`this key belongs to the agent "${w.agent.slug}", not "${want}"`);
      this.finish(1);
      return;
    }
    this.attempt = 0;
    this.opts.handlers.onWelcome?.(w);
  }

  private onStartTurn(f: StartTurn): void {
    // The server sends one turn at a time; a new one means the last is over for it.
    this.runId = f.run_id;
    this.seq = 0;
    this.outbox = [];
    this.acked = 0;
    this.resent = false;
    this.opts.handlers.onStartTurn(f);
  }

  private onAck(runId: number, seq: number): void {
    if (runId !== this.runId) return;
    if (seq > this.acked) {
      this.acked = seq;
      this.resent = false;
      this.outbox = this.outbox.filter((p) => p.seq > seq);
      return;
    }
    // An ack that does not move means the server kept nothing after it: send the rest again, once.
    if (!this.resent && this.outbox.length > 0) {
      this.resent = true;
      for (const p of this.outbox) this.sendEvent(p);
    }
  }

  private endTurn(): void {
    this.runId = 0;
    this.outbox = [];
  }

  private sendEvent(p: Pending): void {
    this.send({ type: 'turn_event', run_id: this.runId, seq: p.seq, line: p.line });
  }

  private send(frame: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  private nextDelay(): number {
    const min = this.opts.minDelayMs ?? 1_000;
    const max = this.opts.maxDelayMs ?? 30_000;
    const base = Math.min(max, min * 2 ** this.attempt++);
    return base / 2 + (this.opts.random ?? Math.random)() * (base / 2);
  }

  private armSilence(): void {
    this.clearSilence();
    this.silence = setTimeout(() => this.ws?.terminate(), SILENCE_MS);
  }

  private clearSilence(): void {
    if (this.silence) clearTimeout(this.silence);
    this.silence = null;
  }
}
