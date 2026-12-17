import type {
  Capability,
  ClipRequest,
  MediaErrorCode,
  MusicRequest,
  ProviderId,
  StillRequest,
  VoiceRequest,
} from '@friday/shared';
import { HttpError } from '../../util.js';

// The media seam's own types (docs/video-plan.md, Sub-project 4). The wire
// shapes live in @friday/shared; these are what a driver is handed and what it
// hands back.

// A request after the server has resolved it: the reference image is an
// absolute path inside the run's worktree, and every optional field that a
// provider needs has been filled from the project's settings or the registry.
export type MediaCall =
  | { kind: 'clip'; req: ClipRequest & { resolution: string | null; image: string | null } }
  | { kind: 'still'; req: StillRequest }
  | { kind: 'voice'; req: VoiceRequest & { voice: string | null } }
  | { kind: 'music'; req: MusicRequest & { sound_effect: boolean } };

// What a driver works with for one job: the directory it may write into (and
// nowhere else) and the model the registry resolved.
export interface DriverJob {
  jobId: number;
  dir: string;
  model: string;
  call: MediaCall;
}

// A driver's answer: the file is made, or the vendor took the job and will be
// polled with the id it gave back. cost_usd, when a vendor reports what it
// actually charged, replaces the registry's estimate.
export type DriverOutcome =
  | { status: 'done'; file: string; mediaType: string; seconds: number | null; costUsd?: number }
  | { status: 'running'; vendorJobId: string };

export interface DriverTestResult {
  ok: boolean;
  message: string;
}

export interface MediaDriver {
  id: ProviderId;
  capabilities: readonly Capability[];
  // Whether the instance has what this provider needs (its keys, its URL).
  connected(): boolean;
  start(job: DriverJob): Promise<DriverOutcome>;
  // Asks an asynchronous vendor about a job it accepted: done, or null while it
  // is still being made. Throws VendorForgotError when the vendor no longer
  // knows the id. A driver whose vendor answers synchronously leaves it out.
  poll?(job: DriverJob, vendorJobId: string): Promise<DriverOutcome | null>;
  // The fewest milliseconds between two polls when the vendor documents a
  // slower status cadence than the seam's default (Runway: every 5 s).
  pollMs?: number;
  // The Settings button: tells a bad key apart from a network failure.
  test(): Promise<DriverTestResult>;
}

const STATUS: Record<MediaErrorCode, number> = {
  unauthorized: 401,
  bad_request: 400,
  no_provider: 422,
  over_budget: 402,
  vendor_refused: 422,
  vendor_timeout: 504,
};

// Every media failure carries a code the shim prints and the prompt's rules
// act on (reword once on vendor_refused, ask a person on over_budget).
export class MediaError extends HttpError {
  code: MediaErrorCode;
  constructor(code: MediaErrorCode, message: string) {
    super(STATUS[code], message);
    this.code = code;
  }
}

export class VendorForgotError extends Error {}
