import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';

export interface CaffeinateState {
  supported: boolean;
  active: boolean;
}

export class CaffeinateController {
  private child: ChildProcess | null = null;
  private readonly supported: boolean;
  private readonly mockMode: boolean;
  private mockActive = false;

  constructor(options: { mockMode?: boolean } = {}) {
    this.mockMode = Boolean(options.mockMode);
    this.supported =
      this.mockMode || (process.platform === 'darwin' && fs.existsSync('/usr/bin/caffeinate'));
  }

  getState(): CaffeinateState {
    if (this.mockMode) {
      return { supported: true, active: this.mockActive };
    }
    const alive = Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    return { supported: this.supported, active: alive };
  }

  setEnabled(enabled: boolean): CaffeinateState {
    if (!this.supported) {
      return { supported: false, active: false };
    }
    if (this.mockMode) {
      this.mockActive = enabled;
      return this.getState();
    }
    if (enabled) {
      if (!this.child || this.child.exitCode !== null || this.child.killed) {
        // -i idle sleep, -m disk sleep, -s AC system sleep; -w ties lifetime to this bridge PID
        const proc = spawn('/usr/bin/caffeinate', ['-i', '-m', '-s', '-w', String(process.pid)], {
          stdio: 'ignore',
          detached: false,
        });
        proc.on('exit', () => {
          if (this.child === proc) {
            this.child = null;
          }
        });
        proc.on('error', () => {
          if (this.child === proc) {
            this.child = null;
          }
        });
        this.child = proc;
      }
    } else {
      this.stop();
    }
    return this.getState();
  }

  stop(): void {
    this.mockActive = false;
    if (this.child && this.child.exitCode === null) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.child = null;
  }
}
