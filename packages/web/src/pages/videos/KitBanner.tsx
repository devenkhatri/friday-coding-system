import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Palette } from 'lucide-react';
import { Button, Spinner, toastError } from '../../ui';
import { startBrandNotes } from '../docs/helpers';

// Never a block: Generate works without a kit, the run just gets a neutral theme.
export function KitBanner({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const [starting, setStarting] = useState(false);
  const start = async () => {
    setStarting(true);
    try {
      await startBrandNotes(projectId);
      await qc.invalidateQueries({ queryKey: ['docs', projectId] });
    } catch (err) {
      toastError(err);
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className="mb-5 flex flex-wrap items-center gap-3 bg-panel border border-bord rounded-xl px-4 py-3">
      <Palette size={16} className="text-accent shrink-0" />
      <p className="text-[13px] text-muted flex-1 min-w-[220px]">
        This project has no brand kit yet, so videos get a neutral look. Add logos, fonts, colours and voice in{' '}
        <Link to={`/projects/${projectId}/docs`} className="text-accent hover:underline">
          Docs
        </Link>
        .
      </p>
      <Button size="sm" disabled={starting} onClick={() => void start()}>
        {starting ? <Spinner /> : <Palette size={12} />} Start brand kit
      </Button>
    </div>
  );
}
