import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 h-[19px] px-1.5 rounded-md text-[11px] font-semibold border',
  {
    variants: {
      variant: {
        default: 'border-bord text-muted',
        outline: '',
        soft: 'border-transparent',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {
  color?: string;
  soft?: boolean;
}

export function Badge({ className, color, soft, variant: _variant, style, ...props }: BadgeProps) {
  // color-mix (not hex + alpha suffix) so soft tints also work for token colors like "var(--yellow)".
  const colorStyle = color
    ? soft
      ? { backgroundColor: `color-mix(in srgb, ${color} 13%, transparent)`, color }
      : { borderColor: color, color }
    : undefined;
  return (
    <span
      style={{ ...colorStyle, ...style }}
      className={cn(badgeVariants({ variant: color ? (soft ? 'soft' : 'outline') : 'default' }), className)}
      {...props}
    />
  );
}
