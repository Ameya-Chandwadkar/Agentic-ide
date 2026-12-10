export type LlmErrorCode =
  'connection' | 'timeout' | 'aborted' | 'http' | 'model_not_found' | 'protocol';

/** Every failure surfaced by an {@link LlmClient}. `message` is written to be shown to the user. */
export class LlmError extends Error {
  override readonly name = 'LlmError';
  readonly code: LlmErrorCode;
  readonly status: number | undefined;

  constructor(
    code: LlmErrorCode,
    message: string,
    extra: { status?: number; cause?: unknown } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.code = code;
    this.status = extra.status;
  }
}

export function isLlmError(err: unknown, code?: LlmErrorCode): err is LlmError {
  return err instanceof LlmError && (code === undefined || err.code === code);
}

export function isAbortLike(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}
