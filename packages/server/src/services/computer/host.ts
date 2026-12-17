// The machine the assistant operates. A stub until a real host is set, so every
// piece built on top of it is testable with no machine at all.

export interface HostDisplay {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  primary: boolean;
}

export interface Host {
  readonly platform: string; // 'win32' | 'darwin' | 'linux' | 'none'
  readonly supported: boolean;
  readonly operable: boolean; // true when this host can really drive the machine (a real host, not a stub)
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
  displays(): HostDisplay[];
  stop(): void; // kill the host process if any
}

export class NullHost implements Host {
  readonly platform = 'none';
  readonly supported = false;
  readonly operable = false;
  call(): Promise<unknown> {
    return Promise.reject(new Error('unsupported: this machine cannot be operated'));
  }
  displays(): HostDisplay[] {
    return [];
  }
  stop(): void {}
}

let host: Host = new NullHost();

export function currentHost(): Host {
  return host;
}

export function setHost(next: Host): void {
  host = next;
}

// Whether an operator job can be offered at all: false on the stub, so the
// assistant never promises to operate a machine it cannot reach.
export function canOperate(): boolean {
  return currentHost().operable;
}
