import * as React from 'react';
import { cn } from '@/lib/utils';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        'w-full h-8.5 px-3 rounded-lg bg-bg border border-bord2 text-[13px] placeholder:text-faint focus:border-accent transition-colors',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';
