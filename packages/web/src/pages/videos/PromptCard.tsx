import { useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { api, type VideoCreated } from '../../api';
import { newBucket } from '../../components/Attachments';
import { PromptBox } from '../../components/PromptBox';
import { Button, Spinner, toastError } from '../../ui';
import { FORMATS, LENGTHS, askWithChips, type LengthId, type VideoFormat } from './types';

const chipCls = (on: boolean) =>
  `h-7 px-2.5 rounded-full border text-[12px] font-medium transition-colors ${
    on ? 'border-accent bg-accent-soft text-accent' : 'border-bord2 text-muted hover:text-ink hover:border-bord'
  }`;

// The landing box: one big prompt with a paperclip, optional format and length
// chips, and Generate, which creates and starts the task in one step.
export function PromptCard({ projectId, onCreated }: { projectId: string; onCreated: (taskId: number) => void }) {
  const [text, setText] = useState('');
  // Nothing owns the files before the task exists, so they upload to a bucket the server re-owns.
  const [bucket, setBucket] = useState(newBucket);
  const [format, setFormat] = useState<VideoFormat | null>(null);
  const [length, setLength] = useState<LengthId | null>(null);
  const [busy, setBusy] = useState(false);

  const generate = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const res = await api.post<VideoCreated>(`/api/projects/${projectId}/videos`, {
        text: askWithChips(text, format, length),
        attachment_bucket: bucket,
      });
      setText('');
      setFormat(null);
      setLength(null);
      setBucket(newBucket());
      onCreated(res.task_id);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-panel border border-bord rounded-xl p-4 max-sm:p-3">
      <PromptBox
        value={text}
        onChange={setText}
        target={{ bucket }}
        onSubmit={() => void generate()}
        disabled={busy}
        minRows={4}
        maxRows={12}
        ariaLabel="Describe the video"
        placeholder="Describe the video you want: what it is for, what it should show, the feel."
        attachLabel="Attach files"
        textareaClassName="text-[14px]"
      />
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-1.5" role="group" aria-label="Format">
          {FORMATS.map(f => (
            <button
              key={f}
              type="button"
              aria-pressed={format === f}
              className={chipCls(format === f)}
              onClick={() => setFormat(format === f ? null : f)}
            >
              {f}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5" role="group" aria-label="Length">
          {LENGTHS.map(l => (
            <button
              key={l.id}
              type="button"
              aria-pressed={length === l.id}
              className={chipCls(length === l.id)}
              onClick={() => setLength(length === l.id ? null : l.id)}
            >
              {l.label}
            </button>
          ))}
        </div>
        <Button className="ml-auto" disabled={!text.trim() || busy} onClick={() => void generate()}>
          {busy ? <Spinner /> : <ArrowUp size={14} />} Generate
        </Button>
      </div>
    </div>
  );
}
