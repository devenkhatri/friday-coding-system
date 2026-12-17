import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { slug, errorMessage } from '../util.js';
import type { LimitBucket, PlanLimits } from '@friday/shared';

// The bits of ~/.claude/.credentials.json this module reads. Read-only: never
// refreshed or written back here, so this never fights the CLI over which
// token is current.
interface ClaudeCredentials {
  claudeAiOauth?: {
    accessToken?: string;
    expiresAt?: number;
    subscriptionType?: string;
  };
}

// One entry in the usage endpoint's `limits` array.
interface UsageLimitEntry {
  kind?: string;
  percent?: number;
  resets_at?: string;
  scope?: { model?: { display_name?: string } };
}

interface UsageResponse {
  limits?: UsageLimitEntry[];
}

// How much of the Claude subscription this machine's claude login has burned, as a
// percentage of each plan limit. Friday's own cost_usd totals answer "what did we
// spend"; only Anthropic knows the denominator, so we ask the same endpoint the
// claude CLI's /usage view asks, with the OAuth token from that CLI's credentials
// file. Read-only by design: Friday never refreshes the token and never writes the
// file back, so it can't fight the CLI over whose token is current.
//
// A pay-as-you-go setup has no plan limits at all. When anything is missing -
// no login, an expired token, an account that reports no buckets - we report why
// rather than inventing a percentage.

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CACHE_MS = 60_000;

function credentialsFile(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(dir, '.credentials.json');
}

function readLogin(): { token: string; plan: string | null } | { error: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(credentialsFile(), 'utf8');
  } catch {
    return { error: 'no claude login was found on this machine - run "claude login"' };
  }
  let oauth: ClaudeCredentials['claudeAiOauth'];
  try {
    oauth = (JSON.parse(raw) as ClaudeCredentials).claudeAiOauth;
  } catch {
    return { error: "this machine's claude credentials file could not be parsed" };
  }
  const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken : '';
  if (!token) return { error: "this machine's claude login is not a subscription login, so it has no plan limits" };
  if (typeof oauth?.expiresAt === 'number' && oauth.expiresAt <= Date.now()) {
    return { error: "this machine's claude login token has expired - run any claude command to refresh it" };
  }
  return { token, plan: typeof oauth?.subscriptionType === 'string' ? oauth.subscriptionType : null };
}

// Anthropic reports one entry per limit: the rolling 5-hour session, the weekly
// all-models limit, and a weekly limit scoped to a single model family (Fable
// today). Entries we don't recognise are dropped rather than guessed at.
function toBucket(entry: UsageLimitEntry): LimitBucket | null {
  const percent = Number(entry.percent);
  if (!Number.isFinite(percent)) return null;
  const resets_at = typeof entry.resets_at === 'string' ? entry.resets_at : null;
  const model = entry.scope?.model?.display_name;
  if (entry.kind === 'session') return { id: 'session', label: 'Session (5h)', percent, resets_at };
  if (entry.kind === 'weekly_all') return { id: 'weekly_all', label: 'Weekly (all models)', percent, resets_at };
  if (entry.kind === 'weekly_scoped' && typeof model === 'string' && model.trim()) {
    return { id: `weekly_${slug(model)}`, label: `Weekly (${model})`, percent, resets_at };
  }
  return null;
}

async function fetchPlanLimits(): Promise<PlanLimits> {
  const login = readLogin();
  if ('error' in login) return { plan: null, buckets: [], unavailable: login.error };
  const none = (unavailable: string): PlanLimits => ({ plan: login.plan, buckets: [], unavailable });

  let res: Response;
  try {
    res = await fetch(USAGE_URL, {
      headers: { authorization: `Bearer ${login.token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return none(`Anthropic could not be reached for plan limits (${errorMessage(err)})`);
  }
  if (res.status === 401 || res.status === 403) {
    return none("Anthropic rejected this machine's claude login - run any claude command to refresh it");
  }
  if (!res.ok) return none(`Anthropic returned ${res.status} for plan limits`);

  let data: UsageResponse;
  try {
    data = (await res.json()) as UsageResponse;
  } catch {
    return none('Anthropic returned an unreadable plan limits response');
  }
  const buckets = (Array.isArray(data.limits) ? data.limits : [])
    .map(toBucket)
    .filter((b: LimitBucket | null): b is LimitBucket => !!b);
  if (!buckets.length) return none('this Claude account does not report percentage-based limits');
  return { plan: login.plan, buckets, unavailable: null };
}

// One call per minute at most, shared across every admin watching Settings - the
// usage tiles poll every 15 seconds and this number moves far slower than that.
let cache: { at: number; value: PlanLimits } | null = null;
let inflight: Promise<PlanLimits> | null = null;

export async function getPlanLimits(): Promise<PlanLimits> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  if (!inflight) {
    inflight = fetchPlanLimits()
      .then(value => {
        cache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

export function clearPlanLimitsCache(): void {
  cache = null;
}
