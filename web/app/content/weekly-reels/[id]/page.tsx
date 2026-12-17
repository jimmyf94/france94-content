import { notFound } from 'next/navigation';

import { validReelId } from '@/lib/weekly-reels';

import { WeeklyReels } from '../WeeklyReels';

export default async function WeeklyReelPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!validReelId(id)) notFound();
  return <WeeklyReels key={id} id={id} />;
}
