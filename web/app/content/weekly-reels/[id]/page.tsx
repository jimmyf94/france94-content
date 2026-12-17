import { notFound } from 'next/navigation';

import { validReelId } from '@/lib/weekly-reels';

import { WeeklyReels } from '../WeeklyReels';

export default async function WeeklyReelPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ music?: string }>;
}) {
  const { id } = await params;
  if (!validReelId(id)) notFound();
  const compare = (await searchParams).music === 'compare';
  return <WeeklyReels key={id + (compare ? '-compare' : '')} id={id} compare={compare} />;
}
