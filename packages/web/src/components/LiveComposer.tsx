import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal, X } from 'lucide-react';
import { Badge, Button, Textarea } from '../ui';
import { DocMentionButton, DocMentionMenu, useDocMention } from './DocMention';

// A destructive action offered from the menu rather than a keystroke: it always
// confirms first, and the confirm names the real cost of doing it right now.
export interface ComposerMenuAction {
  label: string;
  confirmMessage: string;
  onConfirm: (text: string) => void | Promise<void>;
  disabled?: boolean;
}

// A message that has not been folded into the transcript yet. Anything but
// 'pending' is already part of the record, so only 'pending' gets onCancel.
export interface ComposerPendingItem {
  id: number | string;
  body: string;
  status: string;
  color?: string;
  onCancel?: () => void;
}

export interface LiveComposerProps {
  label: string;
  placeholder: string;
  helper: React.ReactNode;
  disabled?: boolean;
  busy?: boolean;
  sendLabel?: string;
  onSend: (text: string) => void | Promise<void>;
  menuActions?: ComposerMenuAction[];
  pending?: ComposerPendingItem[];
  compact?: boolean;
  autoFocus?: boolean;
}

// The one composer surface for talking to a run in progress - reused by chat and
// plan mode; the task page has its own box instead now (pages/task/composer/).
// It never decides *what* to say about the run itself: the caller has already
// read the run's state and hands over the placeholder, helper text and
// whichever menu actions make sense right now.
export function LiveComposer({
  label,
  placeholder,
  helper,
  disabled = false,
  busy = false,
  sendLabel = 'Send',
  onSend,
  menuActions = [],
  pending = [],
  compact = false,
  autoFocus = false,
}: LiveComposerProps) {
  const [text, setText] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // `@` opens the project's documents; a pick writes @doc:<slug> into the text.
  const mention = useDocMention(textareaRef, text, setText);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  const send = async () => {
    const body = text.trim();
    if (!body || disabled || busy) return;
    setText('');
    await onSend(body);
  };

  // The interrupt is reachable only through the menu, and only after its
  // confirm - never bound to a keystroke, because it is the one choice here
  // with a real cost.
  const runMenuAction = async (action: ComposerMenuAction) => {
    setMenuOpen(false);
    const body = text.trim();
    if (!body || action.disabled) return;
    if (!confirm(action.confirmMessage)) return;
    setText('');
    await action.onConfirm(body);
  };

  return (
    <div>
      <div className="flex gap-2 items-end">
        <Textarea
          ref={textareaRef}
          rows={compact ? 1 : 2}
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (mention.onKeyDown(e)) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          onBlur={mention.close}
          aria-label={label}
          placeholder={placeholder}
          disabled={disabled}
          className="resize-none"
        />
        <DocMentionMenu mention={mention} anchor={textareaRef} />
        <Button variant="primary" onClick={() => void send()} disabled={disabled || busy || !text.trim()}>
          {sendLabel}
        </Button>
        {menuActions.length > 0 && (
          <div ref={menuRef} className="relative shrink-0">
            <Button
              variant="ghost"
              className="px-2"
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(o => !o)}
              disabled={disabled}
            >
              <MoreHorizontal size={15} />
            </Button>
            {menuOpen && (
              <div
                role="menu"
                className="absolute bottom-10 right-0 z-30 bg-panel border border-bord rounded-xl shadow-[var(--shadow)] py-1.5 w-72 fade-in"
              >
                {menuActions.map(a => (
                  <button
                    key={a.label}
                    role="menuitem"
                    disabled={a.disabled || !text.trim()}
                    onClick={() => void runMenuAction(a)}
                    className="flex items-center gap-2 w-full px-3 h-9 text-left text-[12.5px] text-danger hover:bg-danger-soft transition-colors disabled:opacity-45 disabled:pointer-events-none"
                  >
                    {a.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="flex items-center gap-3 text-[12px] text-muted mt-1.5">
        <span className="min-w-0 flex-1">{helper}</span>
        <DocMentionButton mention={mention} className="shrink-0" />
      </div>

      {pending.length > 0 && (
        <div className="mt-2.5 space-y-1.5">
          {pending.map(p => (
            <div key={p.id} className="flex items-center gap-2.5 text-[12.5px]">
              <Badge color={p.color} soft={!!p.color}>
                {p.status}
              </Badge>
              <span className="text-ink truncate flex-1" title={p.body}>
                {p.body}
              </span>
              {p.onCancel && (
                <button
                  onClick={p.onCancel}
                  title="Cancel message"
                  aria-label="Cancel message"
                  className="text-faint hover:text-danger transition-colors shrink-0"
                >
                  <X size={13} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
