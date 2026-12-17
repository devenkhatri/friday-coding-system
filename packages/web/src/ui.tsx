import React, { useCallback } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Toaster, toast as sonnerToast } from 'sonner';
import { useTheme } from './theme/ThemeProvider';
import { Badge } from './components/ui/badge';
import { DocRef, remarkDocRefs } from './components/DocRef';

// Friday's component kit, built on shadcn/ui primitives (components/ui/*) and themed by tokens.

export { Button } from './components/ui/button';
export { Input } from './components/ui/input';
export { Textarea } from './components/ui/textarea';
export { Select } from './components/ui/select';
export { Badge } from './components/ui/badge';
export { Modal } from './components/ui/dialog';
export { Tabs } from './components/ui/tabs';

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block">
      <div className="text-[11.5px] font-medium text-muted mb-1.5 uppercase tracking-wide">{label}</div>
      {children}
      {hint && <div className="text-[12px] text-faint mt-1">{hint}</div>}
    </label>
  );
}

// Theme tokens, not literal hex, so priorities stay legible in both themes.
export const PRIORITY_COLORS: Record<string, string> = {
  P0: 'var(--red)',
  P1: 'var(--yellow)',
  P2: 'var(--accent)',
  P3: 'var(--muted)',
};

export function PriorityBadge({ p }: { p: string }) {
  return (
    <Badge color={PRIORITY_COLORS[p] ?? 'var(--muted)'} soft>
      {p}
    </Badge>
  );
}

// Projects without a configured prefix keep the plain "#N" id they always had.
export function formatTaskId(
  prefix: string | null | undefined,
  taskNumber: number | null | undefined,
  fallbackId: number,
): string {
  const n = taskNumber ?? fallbackId;
  return prefix ? `${prefix}-${n}` : `#${n}`;
}

export function Avatar({ name, color, size = 22 }: { name: string; color: string; size?: number }) {
  const initials = name
    .split(/\s+/)
    .map(w => w[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return (
    <span
      title={name}
      style={{ width: size, height: size, backgroundColor: color, fontSize: size * 0.42 }}
      className="inline-flex items-center justify-center rounded-full text-white font-semibold shrink-0"
    >
      {initials || '?'}
    </span>
  );
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-block w-4 h-4 border-2 border-bord2 border-t-accent rounded-full animate-spin ${className}`}
    />
  );
}

export function EmptyState({
  icon,
  title,
  children,
}: {
  icon?: React.ReactNode;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-16 px-6 text-muted">
      {icon && <div className="mb-3 opacity-60">{icon}</div>}
      <div className="text-[15px] font-semibold text-ink mb-1">{title}</div>
      <div className="text-[13px] max-w-90">{children}</div>
    </div>
  );
}

// ---------- markdown viewing ----------

// Everything a human writes for the agents (task specs, plans) is Markdown, so
// Preview is the default: that is the document as it reads. Raw exposes the
// source the agents actually consume, and is the mode you edit in.
export type ViewMode = 'preview' | 'raw';

export function ViewModeToggle({
  mode,
  onChange,
  label,
}: {
  mode: ViewMode;
  onChange: (m: ViewMode) => void;
  label: string;
}) {
  return (
    <div className="inline-flex rounded-lg border border-bord overflow-hidden" role="group" aria-label={label}>
      {(['preview', 'raw'] as const).map(m => (
        <button
          key={m}
          onClick={() => onChange(m)}
          aria-pressed={mode === m}
          className={`px-2.5 h-6.5 text-[11.5px] font-medium capitalize transition-colors ${
            mode === m ? 'bg-accent text-accent-fg' : 'text-muted hover:text-ink'
          }`}
        >
          {m}
        </button>
      ))}
    </div>
  );
}

export function MarkdownView({ text, mode }: { text: string; mode: ViewMode }) {
  if (mode === 'raw') {
    return (
      <pre className="whitespace-pre-wrap break-words font-mono text-[12.5px] leading-relaxed text-ink">{text}</pre>
    );
  }
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkDocRefs]}
        // `doc-ref` is a synthetic tag the remarkDocRefs plugin emits (see
        // components/DocRef.tsx), not a real HTML element, so it falls outside
        // react-markdown's `Components` key type - hence the cast via `unknown`
        // rather than widening that shared type.
        components={{ 'doc-ref': DocRef } as unknown as Components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

// ---------- toasts (sonner) ----------

export function useToast() {
  return useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    if (kind === 'error') sonnerToast.error(text, { duration: 5200 });
    else sonnerToast(text, { duration: 2800 });
  }, []);
}

// Shared handler for `catch` blocks: shows the error's message (including ApiError,
// which extends Error) or a fallback for anything else that got thrown.
export function toastError(err: unknown, fallback = 'Something went wrong'): void {
  const message = err instanceof Error ? err.message : fallback;
  sonnerToast.error(message, { duration: 5200 });
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const { theme } = useTheme();
  return (
    <>
      {children}
      <Toaster
        position="bottom-center"
        offset="20px"
        theme={theme}
        toastOptions={{
          classNames: {
            toast:
              'bg-panel2! border! border-bord! text-ink! shadow-[var(--shadow-sm)]! rounded-lg! text-[13px]! px-4! py-2!',
            error: 'bg-panel! border-danger/60! text-danger!',
          },
        }}
      />
    </>
  );
}

// ---------- misc ----------

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function StatusDot({ status }: { status: string }) {
  const colors: Record<string, string> = {
    pending: 'var(--border-2)',
    running: 'var(--ember)',
    waiting: 'var(--yellow)',
    done: 'var(--green)',
    failed: 'var(--red)',
    canceled: 'var(--red)',
    // Stopped reads as a warning rather than a failure: the work is paused, not
    // lost, and Resume can pick it back up. Skipped is left to the muted
    // fallback below - its distinct look (a strikethrough title) belongs to the
    // label beside the dot, not the dot itself.
    stopped: 'var(--yellow)',
  };
  return (
    <span
      style={{ backgroundColor: colors[status] ?? 'var(--border-2)' }}
      className={`inline-block w-2 h-2 rounded-full shrink-0 ${status === 'running' ? 'pulse-dot' : ''}`}
    />
  );
}
