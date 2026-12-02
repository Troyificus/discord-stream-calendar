// Watches the channel's public YouTube feed (no Google account or API key needed). Each new
// upload, Shorts included, becomes a Postiz draft for Bluesky and Threads, and you get a DM.
import { claim, getEntry, markPosted, unclaim } from './socialLog.js';
import { postizConfigured, createPost, uploadMedia, idsFromEnv } from './postiz.js';
import { withHashtags, getGlobalHashtags } from './announce.js';

let running = false;

function channels() {
  const ids = idsFromEnv('POSTIZ_YOUTUBE_CHANNELS');
  return ids.length ? ids : idsFromEnv('POSTIZ_LIVE_CHANNELS');
}

function decodeXml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

// Feed XML -> [{ id, title, url, published, thumbnail, isShort }], newest first.
export function parseFeed(xml) {
  const entries = [];
  for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const pick = (re) => entry.match(re)?.[1];
    const id = pick(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    if (!id) continue;
    const url = pick(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || `https://www.youtube.com/watch?v=${id}`;
    entries.push({
      id,
      title: decodeXml(pick(/<title>([\s\S]*?)<\/title>/) || '').trim(),
      url,
      published: pick(/<published>([^<]+)<\/published>/),
      thumbnail: pick(/<media:thumbnail[^>]*url="([^"]+)"/),
      isShort: url.includes('/shorts/')
    });
  }
  return entries;
}

export function buildVideoText(video, globalTags = '') {
  const label = video.isShort ? 'New Short' : 'New video';
  return withHashtags(`${label} on the TNT Nerds channel: ${video.title}\n\n${video.url}`, '', globalTags);
}

async function fetchThumbnail(video) {
  // maxresdefault is sharper but doesn't exist for every video; fall back to the feed's one.
  for (const url of [`https://i.ytimg.com/vi/${video.id}/maxresdefault.jpg`, video.thumbnail].filter(Boolean)) {
    const res = await fetch(url);
    if (res.ok) return Buffer.from(await res.arrayBuffer());
  }
  return null;
}

async function notify(client, text) {
  const target = process.env.REMINDER_DISCORD_USER_ID;
  if (!target) return;
  try {
    const user = await client.users.fetch(target);
    await user.send(text);
  } catch (err) {
    console.error('YouTube draft DM failed:', err.message);
  }
}

export async function checkYouTube(client) {
  const channelId = process.env.YOUTUBE_CHANNEL_ID;
  if (!channelId || !postizConfigured() || !channels().length) return;

  const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`);
  if (!res.ok) throw new Error(`YouTube feed: HTTP ${res.status}`);
  const videos = parseFeed(await res.text());

  // First run: treat everything already on the channel as seen, so old videos aren't drafted.
  const seedRef = `seed:${channelId}`;
  if (!(await getEntry('youtube', seedRef))) {
    for (const v of videos) {
      if (await claim('youtube', v.id)) await markPosted('youtube', v.id, null);
    }
    await claim('youtube', seedRef);
    await markPosted('youtube', seedRef, null);
    console.log(`YouTube watcher: started, ${videos.length} existing video(s) marked as seen.`);
    return;
  }

  // Oldest first, so drafts appear in upload order.
  for (const video of [...videos].reverse()) {
    if (!(await claim('youtube', video.id))) continue;
    try {
      const thumb = await fetchThumbnail(video);
      const media = thumb ? await uploadMedia(thumb, `youtube-${video.id}.jpg`, 'image/jpeg') : null;
      const postId = await createPost({
        integrationIds: channels(),
        content: buildVideoText(video, await getGlobalHashtags()),
        image: media,
        type: 'draft',
        date: new Date(Date.now() + 60 * 60 * 1000)
      });
      await markPosted('youtube', video.id, postId);
      console.log(`YouTube: drafted "${video.title}".`);
      await notify(
        client,
        `📺 New ${video.isShort ? 'Short' : 'video'} on YouTube: **${video.title}**\nIt's waiting in Postiz as a draft for Bluesky and Threads. Schedule it if you want it shared, or delete it.`
      );
    } catch (err) {
      await unclaim('youtube', video.id); // try again next check
      throw err;
    }
  }
}

export function startYouTubeWatcher(client) {
  if (!process.env.YOUTUBE_CHANNEL_ID) return;
  const minutes = Number(process.env.YOUTUBE_CHECK_MINUTES || 15);
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await checkYouTube(client);
    } catch (err) {
      console.error('YouTube check failed:', err.message);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, minutes * 60 * 1000);
}
