import { Button as ApolloButton, useAction } from '@nkzw/design';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';
import { useFormStatus } from 'react-dom';

export const buttonVariants = cva('nkzw-button codiff-button', {
  defaultVariants: {
    size: 'default',
    variant: 'default',
  },
  variants: {
    size: {
      default: 'codiff-button-size-default',
      icon: 'codiff-button-size-icon',
      lg: 'codiff-button-size-lg',
      sm: 'codiff-button-size-sm',
    },
    variant: {
      default: 'codiff-button-default',
      destructive: 'codiff-button-destructive',
      ghost: 'codiff-button-ghost',
      link: 'codiff-button-link',
      outline: 'codiff-button-outline',
      positive: 'codiff-button-positive',
      secondary: 'codiff-button-secondary',
    },
  },
});

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants> & {
    action?: () => Promise<unknown> | unknown;
    asChild?: boolean;
    pendingPlaceholder?: ReactNode;
  };

// Keep the published @nkzw/codiff-core/react contract for existing consumers.
// The renderer uses Apollo directly.
export function Button({
  action,
  asChild,
  children,
  className,
  pendingPlaceholder,
  size,
  variant,
  ...props
}: ButtonProps) {
  const classes = buttonVariants({ className, size, variant });
  const run =
    action &&
    (async () => {
      await action();
    });
  if (asChild) {
    return (
      <SlottedButton {...props} action={run} className={classes}>
        {children}
      </SlottedButton>
    );
  }
  const width = props.style?.width;
  const content =
    typeof width === 'number' &&
    typeof children === 'string' &&
    typeof pendingPlaceholder === 'string'
      ? { children, fixedWidth: width, pendingLabel: pendingPlaceholder }
      : { children };
  return (
    <ApolloButton
      type="submit"
      {...props}
      {...content}
      action={run}
      appearance={variant === 'secondary' ? 'tinted' : undefined}
      className={classes}
      size={size === 'sm' ? 'small' : size === 'lg' ? 'large' : undefined}
      tone={variant === 'positive' ? 'success' : variant === 'destructive' ? 'danger' : undefined}
      variant={variant === 'link' || variant === 'ghost' ? 'quiet' : undefined}
    />
  );
}

function SlottedButton({ action, disabled, onClick, ...props }: ButtonProps) {
  const { pending, run } = useAction<void>(
    action &&
      (async () => {
        await action();
      }),
  );
  const { pending: submitting } = useFormStatus();
  const busy = pending || submitting;
  const inactive = disabled || busy;
  return (
    <Slot
      {...props}
      aria-busy={busy || undefined}
      aria-disabled={inactive || undefined}
      onClick={(event: MouseEvent<HTMLButtonElement>) => {
        if (inactive) {
          event.preventDefault();
          return;
        }
        onClick?.(event);
        if (action && !event.defaultPrevented) {
          event.preventDefault();
          run();
        }
      }}
    />
  );
}
