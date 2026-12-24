import { Button, type ButtonProps } from '@nkzw/design';
import type { ReactNode } from 'react';
import { signInWithGitHub } from './sharing/utils.ts';

export default function SignInButton({
  children = 'Continue with GitHub',
  size = 'small',
}: {
  children?: ReactNode;
  size?: ButtonProps['size'];
}) {
  return (
    <Button action={signInWithGitHub} size={size}>
      {children}
    </Button>
  );
}
