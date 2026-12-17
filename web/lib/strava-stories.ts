export type StoryDraft = {
  id: string;
  activity_date: string;
  discipline: string;
  distance_m: number | null;
  media_type: 'image' | 'video';
  status: 'ready' | 'dismissed' | 'shared';
  source_title: string | null;
  layout: 'stats' | 'recap';
  created_at: string;
  attempts: number;
  export_revision: string;
  refresh_requested: boolean;
};

export type StoryPublishInfo = {
  state: 'available' | 'unavailable' | 'publishing' | 'uncertain' | 'published' | 'failed';
  username: string | null;
  message?: string;
};

export const storyColumns = 'id,activity_date,discipline,distance_m,media_type,status,source_title,layout,created_at,attempts,export_revision,refresh_requested';
export const isStoryId = (id: string) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

export function storyResponse(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
