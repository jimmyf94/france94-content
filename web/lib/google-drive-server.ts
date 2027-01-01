import { google } from 'googleapis';
import type { drive_v3 } from 'googleapis';

import { OAUTH_REDIRECT_URI, loadOAuthClientSecrets } from './oauth-secrets';

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v?.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v.trim();
}

// One Studio Drive account per server process. The Google client refreshes
// expiring credentials itself and coalesces concurrent refreshes.
let account: { clientId:string; clientSecret:string; refreshToken:string; drive:drive_v3.Drive } | undefined;
export async function getDriveClient(): Promise<drive_v3.Drive> {
  const { clientId, clientSecret } = loadOAuthClientSecrets();
  const refreshToken = requireEnv('GOOGLE_REFRESH_TOKEN');
  if (account && account.clientId === clientId && account.clientSecret === clientSecret &&
      account.refreshToken === refreshToken) return account.drive;
  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, OAUTH_REDIRECT_URI);
  oauth2Client.setCredentials({ refresh_token: refreshToken });
  const drive = google.drive({ version: 'v3', auth: oauth2Client });
  account = { clientId, clientSecret, refreshToken, drive };
  return drive;
}
