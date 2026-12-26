// After a stream ends, delete its "going live" posts from Bluesky and Threads, so the feeds
// don't keep saying "live now" hours later. Postiz can't do this: deleting a post in Postiz
// only removes it from Postiz, so the bot talks to each platform directly.
//
// Bluesky: BLUESKY_HANDLE + BLUESKY_APP_PASSWORD (an app password, never the real one).
// Threads: THREADS_ACCESS_TOKEN (long-lived, with the threads_delete permission). The bot
//          refreshes it every few days and keeps the newest copy in the settings table.
// Instagram can't be done: its delete API only works for accounts linked to a Facebook Page.
import { supabase } from './supabaseClient.js';
import { deletePost as deletePostizPost, postizConfigured } from './postiz.js';
import { twitchUrl } from './announce.js';

const THREADS_API = 'https://graph.threads.net/v1.0';
const REFRESH_EVERY_MS = 5 * 24 * 60 * 60 * 1000;

export function cleanupEnabled() {
  return (process.env.LIVE_POST_CLEANUP || 'on') !== 'off';
}

// Our going live posts all say "is live" and link the Twitch channel.
export function isLivePostText(text = '') {
  const channel = twitchUrl().replace(/^https:\/\//, '').toLowerCase();
  return /\bis live\b/i.test(text) && text.toLowerCase().includes(channel);
}

function inWindow(isoTime, from, to) {
  const t = new Date(isoTime).getTime();
  return t >= from.getTime() && t <= to.getTime();
}

// ---- Bluesky ----

async function blueskySession() {
  const res = await fetch('https://bsky.social/xrpc/com.atproto.server.createSession', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: process.env.BLUESKY_HANDLE, password: process.env.BLUESKY_APP_PASSWORD })
  });
  if (!res.ok) throw new Error(`Bluesky login failed: HTTP ${res.status} ${await res.text()}`);
  const s = await res.json();
  // Talk to the account's own server (PDS) when the login says where it is.
  const pds = s.didDoc?.service?.find((x) => x.id === '#atproto_pds')?.serviceEndpoint || 'https://bsky.social';
  return { did: s.did, token: s.accessJwt, pds: pds.replace(/\/+$/, '') };
}

async function deleteFromBluesky(from, to) {
  if (!process.env.BLUESKY_HANDLE || !process.env.BLUESKY_APP_PASSWORD) return { skipped: 'not set up' };
  const { did, token, pds } = await blueskySession();
  const auth = { Authorization: `Bearer ${token}` };

  const list = await fetch(
    `${pds}/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(did)}&collection=app.bsky.feed.post&limit=50`,
    { headers: auth }
  );
  if (!list.ok) throw new Error(`Bluesky list failed: HTTP ${list.status}`);
  const { records = [] } = await list.json();

  let deleted = 0;
  for (const r of records) {
    if (!inWindow(r.value?.createdAt, from, to) || !isLivePostText(r.value?.text)) continue;
    const rkey = r.uri.split('/').pop();
    const del = await fetch(`${pds}/xrpc/com.atproto.repo.deleteRecord`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: did, collection: 'app.bsky.feed.post', rkey })
    });
    if (del.ok) deleted += 1;
    else console.error(`Bluesky delete of ${rkey} failed: HTTP ${del.status} ${await del.text()}`);
  }
  return { deleted };
}

// ---- Threads ----

async function getSetting(key) {
  const { data } = await supabase.from('settings').select('value').eq('key', key).maybeSingle();
  return data?.value ?? null;
}

async function setSetting(key, value) {
  await supabase.from('settings').upsert({ key, value });
}

async function threadsToken() {
  return (await getSetting('threads_token')) || process.env.THREADS_ACCESS_TOKEN || null;
}

// Long-lived Threads tokens last 60 days; refreshing gives a fresh 60. Done every 5 days,
// so it never runs out while the bot is running.
export async function refreshThreadsToken({ force = false } = {}) {
  const token = await threadsToken();
  if (!token) return;
  const last = Number(await getSetting('threads_token_refreshed_at')) || 0;
  if (!force && Date.now() - last < REFRESH_EVERY_MS) return;
  const res = await fetch(`https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(token)}`);
  if (!res.ok) {
    console.error(`Threads token refresh failed: HTTP ${res.status} ${await res.text()}`);
    return;
  }
  const body = await res.json();
  await setSetting('threads_token', body.access_token);
  await setSetting('threads_token_refreshed_at', String(Date.now()));
  console.log('Threads token refreshed.');
}

async function deleteFromThreads(from, to) {
  const token = await threadsToken();
  if (!token) return { skipped: 'not set up' };
  const since = Math.floor(from.getTime() / 1000);
  const list = await fetch(
    `${THREADS_API}/me/threads?fields=id,text,timestamp&since=${since}&limit=50&access_token=${encodeURIComponent(token)}`
  );
  if (!list.ok) throw new Error(`Threads list failed: HTTP ${list.status} ${await list.text()}`);
  const { data = [] } = await list.json();

  let deleted = 0;
  for (const post of data) {
    if (!inWindow(post.timestamp, from, to) || !isLivePostText(post.text)) continue;
    const del = await fetch(`${THREADS_API}/${post.id}?access_token=${encodeURIComponent(token)}`, { method: 'DELETE' });
    if (del.ok) deleted += 1;
    else console.error(`Threads delete of ${post.id} failed: HTTP ${del.status} ${await del.text()}`);
  }
  return { deleted };
}

// ---- Postiz (tidy its calendar too) ----

async function deleteFromPostiz(from, to) {
  if (!postizConfigured()) return { skipped: 'not set up' };
  const { data = [] } = await supabase
    .from('social_posts')
    .select('ref, postiz_post_id')
    .eq('kind', 'live')
    .gte('posted_at', from.toISOString())
    .lte('posted_at', to.toISOString());
  let deleted = 0;
  for (const row of data ?? []) {
    if (!row.postiz_post_id) continue;
    try {
      await deletePostizPost(row.postiz_post_id);
      deleted += 1;
    } catch (err) {
      console.error('Postiz delete failed:', err.message);
    }
  }
  return { deleted };
}

// Deletes the going live posts made between a few minutes before the stream started and
// now. Each platform is tried separately, so one failing doesn't stop the others.
export async function deleteLivePosts(startedAt, endedAt = new Date()) {
  const from = new Date(startedAt.getTime() - 10 * 60 * 1000);
  const results = {};
  for (const [name, fn] of [['bluesky', deleteFromBluesky], ['threads', deleteFromThreads], ['postiz', deleteFromPostiz]]) {
    try {
      results[name] = await fn(from, endedAt);
    } catch (err) {
      console.error(`Going live post cleanup (${name}) failed:`, err.message);
      results[name] = { error: err.message };
    }
  }
  console.log('Going live post cleanup:', JSON.stringify(results));
  return results;
}

export function startThreadsTokenRefresh() {
  const tick = () => refreshThreadsToken().catch((err) => console.error('Threads token refresh failed:', err.message));
  tick();
  setInterval(tick, 12 * 60 * 60 * 1000);
}
