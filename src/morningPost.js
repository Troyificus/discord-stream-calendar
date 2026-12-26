// Morning post on each stream day: "Tonight at 20:30: Helldivers 2" (or "Today at 12:00"
// for earlier streams), with a picture card of the game, sent through Postiz.
import { AttachmentBuilder } from 'discord.js';
import { getDayInfo } from './roster.js';
import { renderDayCard } from './calendarImage.js';
import { getThumbnailMap } from './gameThumbnails.js';
import { claim, markPosted, unclaim } from './socialLog.js';
import { postizConfigured, createPost, uploadMedia, idsFromEnv, includesInstagram } from './postiz.js';
import { announceInDiscord, twitchUrl, withHashtags, getGlobalHashtags } from './announce.js';
import { ukParts, formatUkTime } from './ukTime.js';

const CHECK_MS = 60 * 1000;
// Don't announce a stream that starts within this long of the morning post time; by then
// the going live post is about to cover it anyway.
const TOO_CLOSE_MS = 30 * 60 * 1000;

let running = false;

function channels() {
  const ids = idsFromEnv('POSTIZ_MORNING_CHANNELS');
  return ids.length ? ids : idsFromEnv('POSTIZ_LIVE_CHANNELS');
}

// "Tonight" from 17:00 UK onwards, "Today" before that.
export function whenWord(startUtc) {
  const hour = Number(formatUkTime(startUtc).slice(0, 2));
  return hour >= 17 ? 'Tonight' : 'Today';
}

const TEMPLATES = [
  (when, time, game, link) => `${when} at ${time}: ${game} on TNT Nerds! Come and join us: ${link}`,
  (when, time, game, link) => `${game} ${when.toLowerCase()} at ${time} (UK time). See you there: ${link}`,
  (when, time, game, link) => `${when} on TNT Nerds: ${game}, live from ${time} UK. ${link}`
];

export function buildMorningText(info, globalTags = '') {
  const time = formatUkTime(info.start_time_utc);
  const template = TEMPLATES[Math.floor(Math.random() * TEMPLATES.length)];
  return withHashtags(template(whenWord(info.start_time_utc), time, info.game, twitchUrl()), info.hashtags, globalTags);
}

// Today's card and text, or null if there's no stream with a game and time today.
async function buildMorning(info) {
  const time = formatUkTime(info.start_time_utc);
  const thumbnails = await getThumbnailMap();
  const options = {
    whenLabel: `${whenWord(info.start_time_utc).toUpperCase()} · ${time} UK`,
    channel: twitchUrl().replace(/^https:\/\//, '')
  };
  const card = await renderDayCard(info, thumbnails, options);
  // Instagram gets the morning post as a full height Story, gone by itself after 24 hours.
  const portraitCard = () => renderDayCard(info, thumbnails, { ...options, story: true });
  return { card, portraitCard, text: buildMorningText(info, await getGlobalHashtags()) };
}

// Uploads the card to Postiz, plus a 9:16 Story version when one of the channels is Instagram.
// If the Story one fails, Instagram just gets the normal card.
async function uploadCards(card, portraitCard, ids, name) {
  const image = await uploadMedia(card, `${name}.jpg`, 'image/jpeg');
  let instagramImage = null;
  if (await includesInstagram(ids)) {
    try {
      instagramImage = await uploadMedia(await portraitCard(), `${name}-story.jpg`, 'image/jpeg');
    } catch (err) {
      console.error('Portrait card for Instagram failed, using the normal one:', err);
    }
  }
  return { image, instagramImage };
}

// Sends today's morning post to just the given Postiz channels: no Discord, and it
// doesn't count as the day's morning post. For catching up a newly connected channel.
export async function postMorningTo(integrationIds) {
  const today = ukParts().isoDate;
  const info = (await getDayInfo([today])).get(today);
  if (!info?.game || !info.start_time_utc) return 'No stream with a game and time today.';
  const { card, portraitCard, text } = await buildMorning(info);
  const images = await uploadCards(card, portraitCard, integrationIds, `tnt-today-${today}`);
  const postId = await createPost({ integrationIds, content: text, ...images, instagramPostType: 'story', type: 'now' });
  return postId ? `Posted (${postId}): ${text.split('\n')[0]}` : 'Postiz skipped every channel given.';
}

// Posts today's announcement if there's a stream today that hasn't started yet.
// Returns a short summary for logs.
export async function postMorning(client, { force = false } = {}) {
  const today = ukParts().isoDate;
  const info = (await getDayInfo([today])).get(today);
  if (!info?.game || !info.start_time_utc) return 'No stream with a game and time today.';

  const startsIn = new Date(info.start_time_utc).getTime() - Date.now();
  if (!force && startsIn < TOO_CLOSE_MS) return 'Today\'s stream starts too soon (or already has); skipping the morning post.';

  if (!(await claim('morning', today))) return 'Already posted this morning.';
  try {
    const { card, portraitCard, text } = await buildMorning(info);

    await announceInDiscord(client, { content: text, files: [new AttachmentBuilder(card, { name: 'today.jpg' })] });

    let postId = null;
    if (postizConfigured() && channels().length) {
      const images = await uploadCards(card, portraitCard, channels(), `tnt-today-${today}`);
      postId = await createPost({ integrationIds: channels(), content: text, ...images, instagramPostType: 'story', type: 'now' });
    }
    await markPosted('morning', today, postId);
    return `Posted: ${text.split('\n')[0]}`;
  } catch (err) {
    await unclaim('morning', today); // let the next check try again
    throw err;
  }
}

// Once today's post is done (or there's nothing to post), stop checking until tomorrow.
// After 3 failed attempts in a day, give up rather than retrying every minute.
let doneForDate = null;
let failures = { date: null, count: 0 };

async function maybePostMorning(client) {
  if ((process.env.MORNING_POST || 'on') === 'off') return;
  const now = ukParts();
  if (now.hhmm < (process.env.MORNING_POST_TIME || '09:00') || doneForDate === now.isoDate) return;
  if (failures.date === now.isoDate && failures.count >= 3) return;
  try {
    const result = await postMorning(client);
    doneForDate = now.isoDate;
    if (result.startsWith('Posted')) console.log(`Morning post: ${result}`);
  } catch (err) {
    failures = { date: now.isoDate, count: failures.date === now.isoDate ? failures.count + 1 : 1 };
    throw err;
  }
}

export function startMorningLoop(client) {
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await maybePostMorning(client);
    } catch (err) {
      console.error('Morning post failed:', err);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, CHECK_MS);
}
