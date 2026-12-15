// Sends today's morning post to just the Postiz channels you name (no Discord, and it
// doesn't count as the day's morning post). Handy after connecting a new channel.
// Run: docker compose run --rm discord-stream-calendar npm run morning-to -- <channelId>[,<channelId>]
import 'dotenv/config';
import { postizConfigured } from './postiz.js';
import { postMorningTo } from './morningPost.js';

const ids = (process.argv[2] || '').split(',').map((s) => s.trim()).filter(Boolean);
if (!postizConfigured()) {
  console.error('Set POSTIZ_API_URL and POSTIZ_API_KEY in .env first.');
  process.exit(1);
}
if (!ids.length) {
  console.error('Give the Postiz channel ID(s), e.g. npm run morning-to -- abc123. List them with npm run postiz-channels.');
  process.exit(1);
}
console.log(await postMorningTo(ids));
process.exit(0);
