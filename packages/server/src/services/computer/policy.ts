import type { JobStatus } from '@friday/shared';
import { getSetting, parseJson, setSetting } from '../../db.js';
import { HttpError, redactSecrets, truncate } from '../../util.js';
import { effectiveRisk, type AnyTool, type JobContext } from './registry.js';
import { halted } from './stop.js';

export type Decision = { kind: 'allow' } | { kind: 'refused'; reason: string } | { kind: 'confirm'; summary: string };

export interface Policy {
  medium: 'auto' | 'ask';
}

export const DEFAULT_POLICY: Policy = { medium: 'auto' };

const key = (userId: number) => `computer_policy:${userId}`;

export function policyFor(userId: number): Policy {
  const stored = parseJson<Partial<Policy>>(getSetting(key(userId)), {});
  return stored.medium === 'auto' || stored.medium === 'ask' ? { medium: stored.medium } : { ...DEFAULT_POLICY };
}

export function setPolicy(userId: number, policy: Policy): Policy {
  if (policy.medium !== 'auto' && policy.medium !== 'ask') throw new HttpError(400, 'medium must be auto or ask');
  const next: Policy = { medium: policy.medium };
  setSetting(key(userId), JSON.stringify(next));
  return next;
}

export const DESTRUCTIVE_TARGET =
  /\b(delete|remove|discard|destroy|erase|revoke|reset|uninstall|format|empty|clear|send|submit|pay|buy|purchase|checkout|place order|publish|post|share|sign out|log out|logout|shut down|restart|overwrite|replace all|accept all|agree)\b/i;

export function summarize(tool: AnyTool, input: Record<string, unknown>, target: string | null): string {
  const text = target ? `${tool.name} on "${target}"` : `${tool.name} ${JSON.stringify(input)}`;
  return truncate(redactSecrets(text), 200);
}

async function targetOf(tool: AnyTool, input: Record<string, unknown>, job: JobContext): Promise<string | null> {
  try {
    return (await tool.describeTarget?.(input, job)) ?? null;
  } catch {
    return null;
  }
}

export async function decide(
  tool: AnyTool,
  input: Record<string, unknown>,
  job: JobContext & { status: JobStatus },
): Promise<Decision> {
  const reason = halted();
  if (reason) return { kind: 'refused', reason: `stopped: ${reason}` };
  if (job.status !== 'running') return { kind: 'refused', reason: `job is ${job.status}` };

  const risk = effectiveRisk(tool, input);
  if (risk === 'high') {
    return { kind: 'confirm', summary: summarize(tool, input, await targetOf(tool, input, job)) };
  }
  if (risk === 'medium') {
    if (policyFor(job.userId).medium !== 'ask') return { kind: 'allow' };
    return { kind: 'confirm', summary: summarize(tool, input, await targetOf(tool, input, job)) };
  }
  const target = await targetOf(tool, input, job);
  if (target && DESTRUCTIVE_TARGET.test(target)) return { kind: 'confirm', summary: summarize(tool, input, target) };
  return { kind: 'allow' };
}
