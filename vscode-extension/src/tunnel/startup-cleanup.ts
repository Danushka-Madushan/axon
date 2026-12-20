export interface StartupCleanupStep {
  readonly label: string;
  readonly run: () => void | Promise<void>;
}

/** Run startup rollback actions in order without allowing one cleanup failure to skip later cleanup. */
export async function cleanupStartupResources(
  steps: readonly StartupCleanupStep[],
  onError: (label: string, error: unknown) => void,
): Promise<void> {
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      onError(step.label, error);
    }
  }
}