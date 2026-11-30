import { supabase } from './supabaseClient.js';

// Returns { "helldivers 2": "https://...", ... } - lowercase tag -> image URL.
export async function getThumbnailMap() {
  const { data, error } = await supabase.from('game_thumbnails').select('tag, image_url');
  if (error) {
    console.error('Loading thumbnails failed:', error);
    return {};
  }
  const map = {};
  for (const row of data ?? []) {
    map[row.tag.trim().toLowerCase()] = row.image_url;
  }
  return map;
}
