import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

/**
 * Runs HookRelay's apps as real child processes (`node --import tsx <entry>`), like `pnpm dev` but
 * without the watcher, so a test can kill one with SIGKILL exactly like a crash. Output is kept in
 * memory and shown when a wait times out.
 */

export const REPO_ROOT = resolve(__dirname, '..', '..');
const MAX_LINES = 5_000;
const running = new Set<ChildProcess>();

// If the test process itself dies, do not leave apps running in the background.
process.once('exit', () => {
  for (const child of running) child.kill('SIGKILL');
});

export class AppProcess {
  readonly lines: string[] = [];
  readonly exited: Promise<number | null>;

  constructor(
    readonly name: string,
    private readonly child: ChildProcess,
  ) {
    running.add(child);
    const collect = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim() === '') continue;
        this.lines.push(line);
        if (this.lines.length > MAX_LINES) this.lines.shift();
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    this.exited = new Promise((resolveExit) => {
      child.once('exit', (code) => {
        running.delete(child);
        resolveExit(code);
      });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  tail(n = 40): string {
    return this.lines
      .slice(-n)
      .map((line) => `  [${this.name}] ${line}`)
      .join('\n');
  }

  /** Waits until a line of output matches. */
  async waitForLine(pattern: RegExp, timeoutMs = 60_000): Promise<string> {
    return waitFor(
      `${this.name} to print ${pattern}`,
      async () => this.lines.find((l) => pattern.test(l)),
      {
        timeoutMs,
        context: () => this.tail(),
      },
    );
  }

  /** A crash: no shutdown handlers, no offset commits, nothing. */
  async kill(): Promise<void> {
    if (this.alive) this.child.kill('SIGKILL');
    await this.exited;
  }

  /** A normal stop (SIGTERM; on Windows Node ends the process directly). */
  async stop(): Promise<void> {
    if (!this.alive) return;
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 10_000);
    await this.exited;
    clearTimeout(timer);
  }
}

/**
 * Starts `entry` (a TypeScript file, relative to the repo root) with the given extra environment.
 * `built`: run its compiled twin instead (apps/x/src/index.ts -> apps/x/dist/index.js, plain node,
 * packages resolved to their dist too): what production runs, for the load test.
 */
export function startApp(
  name: string,
  entry: string,
  env: Record<string, string>,
  options: { built?: boolean } = {},
): AppProcess {
  const args = options.built
    ? [join(REPO_ROOT, entry.replace('/src/', '/dist/').replace(/\.ts$/, '.js'))]
    : ['--conditions=@hookrelay/source', '--import', 'tsx', join(REPO_ROOT, entry)];
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new AppProcess(name, child);
}

/** Runs a script to completion; rejects with its output if it fails. */
export function runScript(args: string[], env: Record<string, string>): Promise<void> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.once('exit', (code) => {
      if (code === 0) resolveRun();
      else reject(new Error(`${args.join(' ')} exited with ${code}:\n${output}`));
    });
  });
}

/** A TCP port that is free right now (tiny race, fine for tests). */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

/**
 * Polls `check` until it returns something truthy. On timeout the error includes `context()`, which
 * the stack uses to print the last log lines of every process.
 */
export async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined | null | false>,
  options: { timeoutMs?: number; intervalMs?: number; context?: () => string } = {},
): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err; // e.g. the API is not listening yet
    }
    await new Promise((r) => setTimeout(r, options.intervalMs ?? 200));
  }
  const reason = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out waiting for ${what}${reason}\n${options.context?.() ?? ''}`);
}

/**
 * Keeps Windows awake (system and display) until the returned function is called or this process
 * exits, like a video player does: SetThreadExecutionState in a small PowerShell child. It changes no
 * setting; the request ends with the child. On 2026-11-30 two runs were spoiled by Modern Standby, which
 * also starts on AC power when the screen times out. Closing the lid still sleeps. Not Windows: no-op.
 */
export function keepAwake(): () => void {
  if (process.platform !== 'win32') return () => {};
  // ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x1) | ES_DISPLAY_REQUIRED (0x2). The request
  // belongs to the calling thread, so the script stays alive until it is killed.
  const script = [
    'Add-Type -Name Power -Namespace HookRelay -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);\'',
    '[HookRelay.Power]::SetThreadExecutionState([uint32]"0x80000003") | Out-Null',
    'while ($true) { Start-Sleep -Seconds 60 }',
  ].join('; ');
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore',
    windowsHide: true,
  });
  running.add(child);
  child.once('exit', () => running.delete(child));
  return () => {
    child.kill();
  };
}
