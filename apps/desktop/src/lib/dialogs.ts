import { create } from 'zustand';

/** In-app replacements for confirm()/prompt(), which native webviews handle inconsistently. */
export type DialogRequest =
  | {
      kind: 'confirm';
      title: string;
      message: string;
      confirmLabel: string;
      danger: boolean;
      resolve: (ok: boolean) => void;
    }
  | {
      kind: 'text';
      title: string;
      initial: string;
      confirmLabel: string;
      resolve: (value: string | null) => void;
    };

export const useDialog = create<{ current: DialogRequest | undefined; close(): void }>((set) => ({
  current: undefined,
  close: () => set({ current: undefined }),
}));

export function askConfirm(
  title: string,
  message: string,
  opts: { confirmLabel?: string; danger?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) =>
    useDialog.setState({
      current: {
        kind: 'confirm',
        title,
        message,
        confirmLabel: opts.confirmLabel ?? 'OK',
        danger: opts.danger ?? false,
        resolve,
      },
    }),
  );
}

export function askText(title: string, initial = '', confirmLabel = 'OK'): Promise<string | null> {
  return new Promise((resolve) =>
    useDialog.setState({ current: { kind: 'text', title, initial, confirmLabel, resolve } }),
  );
}
