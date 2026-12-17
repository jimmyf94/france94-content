import { notFound } from 'next/navigation';

import { isStoryId } from '@/lib/strava-stories';

import { StoryReview } from '../StoryReview';

export default async function StoryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isStoryId(id)) notFound();
  return <StoryReview key={id} id={id} />;
}
