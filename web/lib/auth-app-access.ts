import type { User } from '@supabase/supabase-js';

export function hasContentAppAccess(user: User | null): boolean {
  const apps = (user?.app_metadata as { apps?: string[] } | undefined)?.apps ?? [];
  return apps.includes('content') || apps.includes('*');
}
