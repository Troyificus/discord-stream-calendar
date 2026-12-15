import { AttachmentBuilder } from 'discord.js';
import { getDayInfo } from './roster.js';
import { renderCalendarImage, renderWeekPortrait } from './calendarImage.js';
import { getThumbnailMap } from './gameThumbnails.js';
import { weekdayAbbr } from './embedBuilder.js';
import { claim, getEntry, markPosted } from './socialLog.js';
import { postizConfigured, createPost, deletePost, uploadMedia, idsFromEnv, includesInstagram } from './postiz.js';
import { announceInDiscord, twitchUrl, withHashtags, getGlobalHashtags, MAX_POST_LENGTH } from './announce.js';
import { ukParts, addDays, mondayOf, ukLocalToDate, formatUkTime } from './ukTime.js';

const CHECK_MS = 60 * 1000;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

let running = false;

function prettyDate(isoDate) {
  return `${Number(isoDate.slice(8, 10))} ${SHORT_MONTHS[Number(isoDate.slice(5, 7)) - 1]}`;
}

export function buildWeeklyText(dayInfo, globalTags = '') {
  const lines = [...dayInfo.values()].map((info) => {
    const time = info.start_time_utc ? formatUkTime(info.start_time_utc) : 'time tbc';
    return `${weekdayAbbr(info.date)}: ${info.game || 'game tbc'}, ${time}`;
  });
  const full = `This week on TNT Nerds 🎮\n${lines.join('\n')}\n(UK times)\n${twitchUrl()}`;
  const text = full.length <= MAX_POST_LENGTH
    ? full
    : `This week on TNT Nerds: ${dayInfo.size} streams 🎮 Full schedule in the picture. ${twitchUrl()}`;
  // Every hashtag from the week's streams, as many as fit.
  const allTags = [...dayInfo.values()].map((info) => info.hashtags).filter(Boolean).join(' ');
  return withHashtags(text, allTags, globalTags);
}

// Builds and sends the schedule for the week starting `weekStart` (a Monday).
// fromDate: leave out days before this (used for midweek updates).
// Returns a short summary string for logs and the admin command.
export async function publishWeek(client, weekStart, { fromDate = null } = {}) {
  const dates = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)).filter((d) => !fromDate || d >= fromDate);
  const dayInfo = await getDayInfo(dates);
  const scheduled = new Map([...dayInfo].filter(([, info]) => info.game || info.start_time_utc));
  if (!scheduled.size) return 'Nothing scheduled that week, so nothing was posted.';

  const thumbnails = await getThumbnailMap();
  // Drawn at double size as a JPEG: sharp when phones enlarge it, and small enough for
  // Bluesky's 1 MB image limit.
  const image = await renderCalendarImage(
    [{ title: `TNT Nerds: week of ${prettyDate(weekStart)}`, dates }],
    scheduled,
    thumbnails,
    { scale: 2, format: 'jpeg', publicView: true }
  );
  const text = buildWeeklyText(scheduled, await getGlobalHashtags());

  const discordMessage = await announceInDiscord(client, { content: text, files: [new AttachmentBuilder(image, { name: 'schedule.jpg' })] });

  const channels = idsFromEnv('POSTIZ_WEEKLY_CHANNELS');
  if (!postizConfigured() || !channels.length) {
    await markPosted('weekly', weekStart, null);
    return discordMessage ? 'Posted in Discord (Postiz is not set up, so no socials).' : 'Nowhere to post: no Discord channel or Postiz channels are set up.';
  }

  const previous = await getEntry('weekly', weekStart);
  const publishAt = ukLocalToDate(weekStart, process.env.WEEKLY_PUBLISH_TIME || '09:00');
  const stillScheduled = publishAt.getTime() > Date.now() + 5 * 60 * 1000;

  // Replace a not yet published post for this week instead of stacking a second one.
  if (previous?.postiz_post_id && stillScheduled) {
    try {
      await deletePost(previous.postiz_post_id);
    } catch (err) {
      console.error('Removing the old scheduled post failed (it may already be gone):', err);
    }
  }

  const media = await uploadMedia(image, `tnt-schedule-${weekStart}.jpg`, 'image/jpeg');
  // Instagram can't take the wide calendar strip, so it gets a portrait list instead.
  let instagramImage = null;
  if (await includesInstagram(channels)) {
    try {
      const portrait = await renderWeekPortrait(`Week of ${prettyDate(weekStart)}`, dates, scheduled, thumbnails, {
        channel: twitchUrl().replace(/^https:\/\//, '')
      });
      instagramImage = await uploadMedia(portrait, `tnt-schedule-${weekStart}-portrait.jpg`, 'image/jpeg');
    } catch (err) {
      console.error('Portrait schedule for Instagram failed (Instagram may reject the wide image):', err);
    }
  }
  const postId = await createPost({
    integrationIds: channels,
    content: text,
    image: media,
    instagramImage,
    type: stillScheduled ? 'schedule' : 'now',
    date: stillScheduled ? publishAt : new Date(),
    // Threads allows one tag: the schedule post always uses this one there.
    threadsTag: process.env.WEEKLY_THREADS_TAG ?? '#varietystreamer'
  });
  await markPosted('weekly', weekStart, postId);
  if (!postId) return `Postiz didn't accept the post for any channel - check the bot logs. ${discordMessage ? 'It did go to Discord.' : ''}`.trim();
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long', hour: '2-digit', minute: '2-digit' }).format(publishAt);
  const socials = stillScheduled ? `scheduled on socials for ${when} UK` : 'posted on socials';
  return `Done: ${discordMessage ? 'posted in Discord and ' : ''}${socials}.`;
}

async function maybePostWeekly(client) {
  const now = ukParts();
  const postDay = Number(process.env.WEEKLY_POST_DAY ?? 0); // 0 = Sunday
  if (now.weekday !== postDay || now.hhmm < (process.env.WEEKLY_POST_TIME || '18:00')) return;

  const weekStart = addDays(mondayOf(now.isoDate), 7); // the coming Monday
  if (await getEntry('weekly', weekStart)) return; // already done this week

  // If the roster isn't filled in yet, try again next minute (until the day ends).
  const dates = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const dayInfo = await getDayInfo(dates);
  if (![...dayInfo.values()].some((info) => info.game || info.start_time_utc)) return;

  if (!(await claim('weekly', weekStart))) return;
  console.log(`Weekly schedule post for ${weekStart}: ${await publishWeek(client, weekStart)}`);
}

export function startWeeklyLoop(client) {
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await maybePostWeekly(client);
    } catch (err) {
      console.error('Weekly schedule post failed:', err);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, CHECK_MS);
}

// For the /schedule-post admin command: on Sunday it covers next week, any other day
// the rest of this week.
export async function postScheduleNow(client) {
  const today = ukParts().isoDate;
  const isSunday = ukParts().weekday === 0;
  const weekStart = isSunday ? addDays(today, 1) : mondayOf(today);
  await claim('weekly', weekStart); // make sure the ledger row exists; fine if it already did
  return publishWeek(client, weekStart, { fromDate: isSunday ? null : today });
}
