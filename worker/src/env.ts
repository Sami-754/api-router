// Runtime environment bindings (generated `Env` from worker-configuration.d.ts + secrets).

export interface WorkerEnv extends Env {
  /** Required secret (>= 32 chars) for HKDF-SHA256 -> AES-256-GCM encryption of upstream keys. */
  MASTER_KEY: string;
  /** Required bearer token protecting /v1/* and /api/*. */
  ROUTER_API_KEY: string;
  /** Optional default routing policy ("auto" | "burn" | "preserve" | "fast" | "reliable" | "cheap" | "priority"). */
  DEFAULT_POLICY?: string;
  /** Optional "true" to skip persisting request_logs rows on Free-tier high-volume bursts. */
  DISABLE_REQUEST_LOGS?: string;
}
