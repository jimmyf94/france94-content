import { TimelineEditor } from '../../TimelineEditor';

export default async function EditReel({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <TimelineEditor key={id} candidateId={id} />;
}
