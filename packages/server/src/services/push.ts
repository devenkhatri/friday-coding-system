import webpush, { WebPushError } from 'web-push';
import { one, many, insert, run, getSetting, setSetting } from '../db.js';
import type { PushSubscriptionRow, UserRow, ProjectMemberRow } from '../db/rows.js';
import { truncate } from '../util.js';

// Web Push: the phone-side half of "the fleet works while you are away".
// VAPID keys are generated once and stored in settings; each browser/device
// registers a subscription; the runner pings project members when an agent
// blocks on a question, fails, or finishes into review. Push must always be
// fire-and-forget: a notification failure can never touch a run.

let configured = false;

export function ensureVapid(): { publicKey: string } {
  let pub = getSetting('vapid_public_key');
  let priv = getSetting('vapid_private_key');
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    pub = keys.publicKey;
    priv = keys.privateKey;
    setSetting('vapid_public_key', pub);
    setSetting('vapid_private_key', priv);
  }
  if (!configured) {
    webpush.setVapidDetails('https://github.com/jwalkoshti21/friday', pub, priv);
    configured = true;
  }
  return { publicKey: pub };
}

export function subscribe(userId: number, sub: { endpoint: string; keys: { p256dh: string; auth: string } }): void {
  if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error('malformed push subscription');
  run('DELETE FROM push_subscriptions WHERE endpoint = ?', sub.endpoint);
  insert('push_subscriptions', {
    user_id: userId,
    endpoint: sub.endpoint,
    p256dh: sub.keys.p256dh,
    auth: sub.keys.auth,
    created_at: new Date().toISOString(),
  });
}

export function unsubscribe(endpoint: string): void {
  run('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint);
}

export function subscriptionCount(userId: number): number {
  return one<{ c: number }>('SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?', userId)!.c;
}

export interface PushPayload {
  title: string;
  body?: string;
  url?: string;
  tag?: string;
}

export async function notifyUsers(userIds: number[], payload: PushPayload): Promise<void> {
  if (!userIds.length) return;
  ensureVapid();
  const subs = many<PushSubscriptionRow>(
    `SELECT * FROM push_subscriptions WHERE user_id IN (${userIds.map(() => '?').join(',')})`,
    ...userIds,
  );
  const body = JSON.stringify({ ...payload, body: truncate(payload.body ?? '', 160) });
  await Promise.allSettled(
    subs.map(async s => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
          TTL: 3600,
        });
      } catch (err) {
        // 404/410 = the browser dropped the subscription; forget it.
        if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) unsubscribe(s.endpoint);
      }
    }),
  );
}

// Everyone who can see the project: instance owner/admins plus explicit members.
export function projectAudience(projectId: number): number[] {
  const admins = many<Pick<UserRow, 'id'>>(`SELECT id FROM users WHERE role IN ('owner','admin')`).map(u => u.id);
  const members = many<Pick<ProjectMemberRow, 'user_id'>>(
    'SELECT user_id FROM project_members WHERE project_id = ?',
    projectId,
  ).map(m => m.user_id);
  return [...new Set([...admins, ...members])];
}

export function notifyProject(projectId: number, payload: PushPayload): void {
  notifyUsers(projectAudience(projectId), payload).catch(() => {
    /* push is best effort */
  });
}
