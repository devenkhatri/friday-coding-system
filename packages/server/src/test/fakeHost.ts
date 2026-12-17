import type { Host, HostDisplay } from '../services/computer/host.js';

// A scripted machine for tests: fill `answers` with a value or a function of the args.
export class FakeHost implements Host {
  readonly platform = 'fake';
  readonly supported = true;
  readonly operable = true;
  calls: { op: string; args: Record<string, unknown> }[] = [];
  answers: Record<string, unknown> = {};
  shown: HostDisplay[] = [{ id: 'd0', x: 0, y: 0, width: 2560, height: 1440, scale: 1, primary: true }];

  call(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ op, args });
    const answer = this.answers[op];
    if (typeof answer !== 'function') return Promise.resolve(answer);
    try {
      return Promise.resolve((answer as (a: Record<string, unknown>) => unknown)(args));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  displays(): HostDisplay[] {
    return this.shown;
  }

  stops = 0;

  stop(): void {
    this.stops++;
  }
}
