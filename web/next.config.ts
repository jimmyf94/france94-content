import path from 'path';
import { fileURLToPath } from 'url';

import { loadEnvConfig } from '@next/env';
import type { NextConfig } from 'next';

const webDir = path.dirname(fileURLToPath(import.meta.url));
// Merge repo-root `.env` — single env file for local dev and Vercel (set env vars in dashboard)
loadEnvConfig(path.join(webDir, '..'));

const repoRoot = path.join(webDir, '..');
const ffmpeg = ['../node_modules/ffmpeg-static/ffmpeg', './node_modules/ffmpeg-static/ffmpeg'];

const nextConfig: NextConfig = {
  // Allow file tracing to reach repo-root `scripts/prompts/` (outside `web/`).
  outputFileTracingRoot: repoRoot,
  outputFileTracingIncludes: {
    '/api/content-review/imports': [...ffmpeg, '../node_modules/ffprobe-static/bin/linux/x64/ffprobe'],
    '/api/content-assets/*/poster': ffmpeg,
    '/api/content-review/candidates/*/timeline/assets': ffmpeg,
    '/api/content-review/weekly-reels/*/soundtrack': ffmpeg,
    '/api/content-review/weekly-reels/*/beat-edit': ffmpeg,
    '/api/content-review/stories/*/publish': ffmpeg,
    '/api/cron/drive-inbox': ffmpeg,
    'app/api/content-review/**': [
      '../scripts/prompts/**/*.txt',
      '../prompts/**/*.md',
    ],
  },
  serverExternalPackages: ['googleapis', 'undici', 'heic-convert', 'ffmpeg-static', 'ffprobe-static'],
  // Shared `scripts/lib/ai` uses NodeNext-style `.js` import specifiers; map them to `.ts` sources.
  webpack: (config) => {
    config.resolve = config.resolve ?? {};
    config.resolve.extensionAlias = {
      '.js': ['.ts', '.tsx', '.js'],
    };
    return config;
  },
};

export default nextConfig;
