import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { StartTurn, TurnStatus } from './connection.js';

export type Env = Record<string, string | undefined>;

/** Where a runner's turn goes: the bridge connection. */
export interface TurnSink {
  sendLine(runId: number, line: string): void;
  sendStatus(status: TurnStatus): void;
}

/** What one turn's lines said, read as the CLI prints them. */
export interface TurnReader {
  read(line: Record<string, any>): void;
  /**
   * How the turn ended, once the CLI exited: null when it printed no result, else whether the
   * result is a success, what to report, and why it failed when the CLI said.
   */
  outcome(): { ok: boolean; error?: string; status: Partial<TurnStatus> } | null;
}

export interface RunnerOptions {
  cwd: string;
  command?: string;
  env?: Env;
  killAfterMs?: number;
  log?: (msg: string) => void;
}

const STDERR_KEEP = 2000;

/** Keeps the listed variables of env, the ones a CLI needs from the bridge's environment. */
export function pickEnv(env: Env, keep: readonly string[]): Env {
  const out: Env = {};
  for (const k of keep) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

/** The version `<command> --version` prints: its first word that looks like one, else its first word. */
export function cliVersion(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, ['--version'], { timeout: 15_000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(versionIn(stdout));
    });
  });
}

export function versionIn(text: string): string {
  const words = text.trim().split(/\s+/);
  return words.find((w) => /^v?\d+\.\d+/.test(w)) ?? words[0] ?? '';
}

/**
 * Runs one CLI turn at a time: the prompt goes on stdin, each stdout line goes to the sink as it
 * comes, and the end of the turn is reported from what the runtime's reader made of the lines.
 */
export abstract class CliRunner {
  private child: ChildProcess | null = null;
  private runId = 0;
  private stopping = false;

  protected constructor(
    protected readonly opts: RunnerOptions,
    private readonly sink: TurnSink,
    /** How the CLI is named in logs and failures, such as "Claude Code". */
    private readonly label: string,
    private readonly defaultCommand: string
  ) {}

  protected abstract args(turn: StartTurn): string[];
  protected abstract childEnv(turn: StartTurn): Env;
  protected abstract reader(turn: StartTurn): TurnReader;
  /** Where the CLI runs: --cwd, unless the CLI needs a folder of the bridge's own. */
  protected spawnCwd(): string {
    return this.opts.cwd;
  }
  /** What the CLI reads on stdin: the prompt as it is, unless the CLI wants it wrapped. */
  protected stdin(turn: StartTurn): string {
    return turn.prompt;
  }
  /** Removes what the runner keeps on disk. */
  protected cleanup(): void {}

  get busy(): boolean {
    return this.child !== null;
  }

  start(turn: StartTurn): void {
    this.stop();
    const runId = turn.run_id;
    const log = this.opts.log ?? (() => {});
    const child = spawn(this.opts.command ?? this.defaultCommand, this.args(turn), {
      cwd: this.spawnCwd(),
      env: this.childEnv(turn),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.runId = runId;
    this.stopping = false;
    log(`run ${runId}: ${this.label} started${turn.resume_session ? ` (resuming ${turn.resume_session})` : ''}`);
    this.sink.sendStatus({ run_id: runId, status: 'started' });

    const reader = this.reader(turn);
    let stderr = '';
    child.stdin!.on('error', () => {});
    child.stdin!.end(this.stdin(turn));
    child.stderr!.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-STDERR_KEEP);
    });
    createInterface({ input: child.stdout! }).on('line', (line) => {
      if (!line.trim()) return;
      this.sink.sendLine(runId, line);
      try {
        reader.read(JSON.parse(line));
      } catch {
        // Not JSON: the server keeps the line as it came.
      }
    });

    const finished = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
      if (this.child !== child) return;
      this.child = null;
      this.runId = 0;
      if (this.stopping) {
        log(`run ${runId}: stopped`);
        return;
      }
      const out = reader.outcome();
      if (out?.ok && !spawnError) {
        log(`run ${runId}: finished`);
        this.sink.sendStatus({ run_id: runId, status: 'finished', ...out.status });
        return;
      }
      const why = spawnError?.message
        ?? out?.error
        ?? (stderr.trim() || `${this.label} exited with ${signal ?? `code ${code}`}`);
      log(`run ${runId}: failed: ${why}`);
      this.sink.sendStatus({ run_id: runId, status: 'failed', error: why, ...(out?.status ?? {}) });
    };
    child.on('error', (err) => finished(null, null, err));
    child.on('close', (code, signal) => finished(code, signal));
  }

  /** Stops the turn without reporting it: the platform already ended or requeued the run. */
  stop(): void {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    child.kill('SIGTERM');
    const t = setTimeout(() => child.kill('SIGKILL'), this.opts.killAfterMs ?? 10_000);
    t.unref();
    child.once('close', () => clearTimeout(t));
  }

  dispose(): void {
    this.stop();
    this.cleanup();
  }
}
