export interface ProcessLifecycleTarget {
  exit(code: number): void;
  exitCode?: string | number;
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  on(event: 'uncaughtException', listener: (error: Error) => void): unknown;
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

export const installProcessLifecycle = ({
  process: processTarget,
  shutdown,
  logError = console.error,
  fatalTimeoutMs = 8_000,
  onFatalTimeout,
}: {
  process: ProcessLifecycleTarget;
  shutdown: (reason: string) => Promise<void>;
  fatalTimeoutMs?: number;
  onFatalTimeout?: (reason: string, elapsedMs: number) => void;
  logError?: (error: unknown) => void;
}) => {
  let started = false;
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => { resolveCompletion = resolve; });

  let fatalTimer: NodeJS.Timeout | undefined;
  const begin = async (reason: string, exitCode: number, error?: unknown) => {
    if (exitCode && !fatalTimer) {
      processTarget.exitCode = 1;
      const startedAt = Date.now();
      // Keep the deadline after drain: unrelated active handles can still prevent exit.
      fatalTimer = setTimeout(() => {
        try {
          onFatalTimeout?.(reason, Date.now() - startedAt);
        } finally {
          processTarget.exit(1);
        }
      }, fatalTimeoutMs);
      // Once cleanup completes, this timer must not delay a natural exit.
      void completion.then(() => fatalTimer?.unref());
      logError(error);
    }
    if (started) return;
    started = true;
    processTarget.exitCode = exitCode;
    try {
      await shutdown(reason);
    } catch (shutdownError) {
      processTarget.exitCode = 1;
      logError(shutdownError);
    } finally {
      resolveCompletion();
    }
  };

  const onSigint = () => { void begin('SIGINT', 0); };
  const onSigterm = () => { void begin('SIGTERM', 0); };
  const onUncaughtException = (error: Error) => { void begin('uncaughtException', 1, error); };
  const onUnhandledRejection = (reason: unknown) => { void begin('unhandledRejection', 1, reason); };

  processTarget.on('SIGINT', onSigint);
  processTarget.on('SIGTERM', onSigterm);
  processTarget.on('uncaughtException', onUncaughtException);
  processTarget.on('unhandledRejection', onUnhandledRejection);

  return {
    completion,
    startupFailed: (error: unknown) => begin('startupFailure', 1, error),
    dispose: () => {
      clearTimeout(fatalTimer);
      processTarget.off('SIGINT', onSigint);
      processTarget.off('SIGTERM', onSigterm);
      processTarget.off('uncaughtException', onUncaughtException);
      processTarget.off('unhandledRejection', onUnhandledRejection);
    },
  };
};
