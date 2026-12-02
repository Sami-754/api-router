// Runtime environment bindings (extends Wrangler-generated `Env` from worker-configuration.d.ts).

export interface WorkerEnv extends Env {
  /** Optional default routing policy ("auto" | "burn" | "preserve" | "fast" | "reliable" | "cheap" | "priority"). */
  DEFAULT_POLICY?: string;
  /** Optional "true" to skip persisting request_logs rows on Free-tier high-volume bursts. */
  DISABLE_REQUEST_LOGS?: string;
}
