// Cloudflare Worker entrypoint.

import type { WorkerEnv } from "./env.js";
import { createWorkerHandler } from "./handlers.js";

const handler = createWorkerHandler();

export default handler satisfies ExportedHandler<WorkerEnv>;
