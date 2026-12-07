// Pings (web push notifications). Each one goes to a phone's or a signed-in session's subscription and,
// when it goes to an account, is written to access_log with the account it went to.
import { buildPushPayload } from '@block65/webcrypto-web-push';

// targets: [{ table: 'phones' | 'sessions', id, push, accountId? }]. A failure never throws.
export async function sendPush(env, targets, { title = 'KS Glovebox', body, url = './', tag = 'ksds' }, { actor = 'server', action = 'ping' } = {}) {
  if (!env.VAPID_PRIVATE_KEY || !env.VAPID_PUBLIC_KEY) return 0;
  const vapid = { subject: env.VAPID_SUBJECT || 'https://key-skills-driving.github.io/', publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  const message = { data: JSON.stringify({ title, body, url, tag }), options: { ttl: 86400 } };
  let sent = 0;
  await Promise.all(targets.map(async (t) => {
    try {
      const sub = JSON.parse(t.push);
      const res = await fetch(sub.endpoint, await buildPushPayload(message, sub, vapid));
      // 404 or 410 means the phone let the subscription go; forget it rather than keep trying.
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare(`UPDATE ${t.table === 'sessions' ? 'sessions' : 'phones'} SET push = NULL WHERE id = ?`).bind(t.id).run();
      } else if (res.ok) sent += 1;
      if (t.accountId) {
        await env.DB.prepare('INSERT INTO access_log (at, actor, action, target, details) VALUES (?, ?, ?, ?, ?)')
          .bind(Date.now(), actor, action, t.accountId, `${tag}: ${res.status}`).run();
      }
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 300);
      console.error('push failed:', msg);
      // Write it down too, so a ping that never left (bad key, broken subscription) shows up in access_log.
      try {
        await env.DB.prepare('INSERT INTO access_log (at, actor, action, target, details) VALUES (?, ?, ?, ?, ?)')
          .bind(Date.now(), actor, action, t.accountId || `${t.table}:${t.id}`, `${tag}: push failed: ${msg}`).run();
      } catch { /* logging must never break the caller */ }
    }
  }));
  return sent;
}

// Every admin who turned pings on: old-style admin phones and signed-in admin accounts.
export async function notifyAdmins(env, message) {
  const phones = (await env.DB.prepare("SELECT id, push FROM phones WHERE admin = 1 AND status = 'approved' AND push IS NOT NULL").all()).results;
  const sessions = (await env.DB.prepare(`SELECT s.id, s.push, s.account_id FROM sessions s JOIN accounts a ON a.id = s.account_id
    WHERE a.role IN ('admin', 'owner') AND a.status = 'active' AND s.push IS NOT NULL`).all()).results;
  return sendPush(env, [
    ...phones.map((p) => ({ table: 'phones', id: p.id, push: p.push })),
    ...sessions.map((s) => ({ table: 'sessions', id: s.id, push: s.push, accountId: s.account_id })),
  ], message);
}
