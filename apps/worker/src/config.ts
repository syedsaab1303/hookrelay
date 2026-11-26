import { hostname } from 'node:os';
import { baseConfigSchema } from '@hookrelay/core';
import { z } from 'zod';

export const workerConfigSchema = baseConfigSchema.extend({
  /**
   * Identifies this worker instance. From M2 it is written to `deliveries.lease_owner`,
   * so it must be unique per running process.
   */
  WORKER_ID: z
    .string()
    .min(1)
    .default(() => `${hostname()}-${process.pid}`),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;
