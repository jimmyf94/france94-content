import { notFound } from 'next/navigation';

import { StoryReview } from '../StoryReview';

export default async function StoryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) notFound();
  return <StoryReview key={id} id={id} />;
}
