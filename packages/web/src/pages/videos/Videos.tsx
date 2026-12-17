import { useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Clapperboard } from 'lucide-react';
import { api, type Doc, type ProjectDetail, type VideoCard } from '../../api';
import { EmptyState, Spinner } from '../../ui';
import TaskModal from '../TaskModal';
import { KitBanner } from './KitBanner';
import { PromptCard } from './PromptCard';
import { VideoCards } from './VideoCards';

// The project's videos (docs/video-plan.md, Sub-project 3): a prompt box that
// creates and starts a task on the Video workflow, and below it a card per video
// task. Video tasks are hidden from the board, so this page is their home; the
// open one is a ?task= param, and the task page opens over it as it does on the board.
export default function Videos() {
  const { projectId = '' } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const [params, setParams] = useSearchParams();
  const openId = params.get('task') ? Number(params.get('task')) : null;

  const { data: videos, isLoading } = useQuery<VideoCard[]>({
    queryKey: ['videos', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/videos`),
  });
  const { data: docs } = useQuery<{ docs: Doc[] }>({
    queryKey: ['docs', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/docs`),
  });
  const noKit = !!docs && !docs.docs.some(d => d.kind === 'brand');
  const cards = [...(videos ?? [])].sort((a, b) =>
    (b.updated_at ?? b.created_at).localeCompare(a.updated_at ?? a.created_at),
  );

  const open = (id: number) => {
    params.set('task', String(id));
    setParams(params);
  };
  const close = () => {
    params.delete('task');
    params.delete('tab');
    setParams(params);
  };

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[1100px] mx-auto px-6 max-sm:px-4 py-6">
        <div className="mb-5">
          <div className="flex items-center gap-2.5 mb-1">
            <Clapperboard size={17} className="text-accent" />
            <h2 className="font-display text-[18px] font-bold text-ink-strong">Videos</h2>
          </div>
          <p className="text-[13px] text-muted max-w-[680px]">
            Describe a video and Friday writes the storyboard, then produces the cut once you approve it.
          </p>
        </div>
        {noKit && <KitBanner projectId={projectId} />}
        <PromptCard projectId={projectId} onCreated={open} />
        <div className="mt-8">
          {isLoading ? (
            <div className="flex justify-center py-10">
              <Spinner />
            </div>
          ) : cards.length ? (
            <VideoCards cards={cards} prefix={project?.project.prefix ?? null} onOpen={open} />
          ) : (
            <EmptyState icon={<Clapperboard size={28} />} title="No videos yet">
              Write what you want above and press Generate.
            </EmptyState>
          )}
        </div>
      </div>
      {openId != null && <TaskModal taskId={openId} project={project} onClose={close} onOpenTask={open} />}
    </div>
  );
}
