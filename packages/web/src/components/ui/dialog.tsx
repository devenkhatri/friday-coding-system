import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { Button } from './button';

export function Modal({
  open,
  onClose,
  title,
  width = 560,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  width?: number;
  children: React.ReactNode;
}) {
  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={next => {
        if (!next) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/55 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onInteractOutside={e => {
            if ((e.target as Element | null)?.closest?.('[data-friday-assistant]')) e.preventDefault();
          }}
          style={{ width, maxWidth: '95vw' }}
          className="fixed z-50 left-1/2 top-[9vh] -translate-x-1/2 bg-panel border border-bord rounded-xl shadow-[var(--shadow)] max-h-[82vh] overflow-y-auto data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 duration-150"
        >
          <DialogPrimitive.Description className="sr-only">Dialog content</DialogPrimitive.Description>
          {title !== undefined ? (
            <div className="flex items-center justify-between px-5 pt-4 pb-1">
              <DialogPrimitive.Title className="text-[15px] font-semibold text-ink-strong">
                {title}
              </DialogPrimitive.Title>
              <DialogPrimitive.Close asChild>
                <Button variant="ghost" size="sm" aria-label="Close">
                  <X size={15} />
                </Button>
              </DialogPrimitive.Close>
            </div>
          ) : (
            <DialogPrimitive.Title className="sr-only">Dialog</DialogPrimitive.Title>
          )}
          <div className="px-5 pb-5 pt-2">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
