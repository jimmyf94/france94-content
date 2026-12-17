export const reviewStates = ['ready', 'shared', 'dismissed'] as const;
export type WeeklyReel = {
  id: string;
  week_start: string;
  week_end: string;
  week_number: number;
  video_count: number;
  photo_count: number;
  duration_seconds: number;
  status: typeof reviewStates[number];
  rendered_at: string;
  attempts: number;
  postedWithAudio?: boolean;
};

export const validReelId = (id: string) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

export function reelFilename(reel: Pick<WeeklyReel, 'week_number' | 'week_start'>) {
  return `France94-S${reel.week_number}-${reel.week_start}.mp4`;
}
