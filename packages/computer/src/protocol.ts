// The host protocol: one JSON object per line each way over the host's stdin and stdout.
// The host writes a HostReady line once it can take requests, then answers each
// HostRequest with one HostReply carrying the same id.
//
// Every coordinate is a physical pixel of the Windows virtual screen (the Windows
// host makes itself DPI aware first). A screenshot carries `scale` (image pixels
// per physical pixel, at most 1) so the caller converts between image space and
// physical space; the host never does.

export type HostOp =
  | 'ping'
  | 'screen.shot'
  | 'ui.tree'
  | 'ui.find'
  | 'mouse.move'
  | 'mouse.click'
  | 'mouse.scroll'
  | 'keyboard.type'
  | 'keyboard.press'
  | 'window.list'
  | 'window.focus'
  | 'app.open'
  | 'clipboard.get'
  | 'clipboard.set'
  | 'release';

export interface HostRequest {
  id: number;
  op: string;
  args: Record<string, unknown>;
}

export type HostReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

export interface HostReady {
  event: 'ready';
  platform: string;
  displays: HostDisplay[];
}

// Mirrors packages/server/src/services/computer/host.ts so a HostProcess can be
// handed to the server's setHost() without this package importing the server.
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
  readonly platform: string;
  readonly supported: boolean;
  readonly operable: boolean; // true when this host can really drive the machine (a real host, not a stub)
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
  displays(): HostDisplay[];
  stop(): void;
}

export interface Screenshot {
  data: string;
  mediaType: 'image/jpeg';
  width: number;
  height: number;
  scale: number;
  display: { id: string; x: number; y: number; width: number; height: number };
}

export interface UiNode {
  id: number;
  depth: number;
  role: string;
  name: string;
  automationId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  enabled: boolean;
  focused: boolean;
  offscreen: boolean;
  value: string;
}

export interface UiTree {
  window: { handle: number; title: string; process: string };
  nodes: UiNode[];
  truncated: boolean;
}

export interface WindowInfo {
  handle: number;
  title: string;
  process: string;
  x: number;
  y: number;
  w: number;
  h: number;
  foreground: boolean;
}
