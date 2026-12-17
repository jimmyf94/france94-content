export type MusicTrack = {
  provider: 'instagram' | 'epidemic';
  id: string;
  title: string;
  artist: string;
  durationMs?: number;
  bpm?: number;
  cover?: string;
  previewUrl?: string;
  openUrl?: string;
  adsEligible?: boolean;
  tags?: string[];
  highlightMs?: number;
};

export class MusicError extends Error {
  constructor(public code: 'unconfigured' | 'forbidden' | 'rate_limit' | 'unavailable' | 'invalid', message: string) {
    super(message);
  }
}
