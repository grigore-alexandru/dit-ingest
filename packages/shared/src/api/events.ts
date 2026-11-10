import { z } from 'zod';
import {
  IsoUtcSchema,
  JobIdSchema,
  JobStateSchema,
  PlanIdSchema,
  ProjectIdSchema,
  VolumeKeySchema,
} from './common.js';
import { DestinationSchema, SingleCopySummarySchema, SourceSchema } from './devices.js';
import { ProgressSnapshotSchema } from './jobs.js';
import { ReplicaSchema } from './sync.js';

/**
 * WebSocket `/api/events` (server → client only; clients send nothing).
 *
 * Auth: browsers cannot set headers on a WebSocket, so the client offers two subprotocols:
 * `new WebSocket(url, [EVENTS_PROTOCOL, 'bearer.' + token])`. The server rejects the upgrade with 401
 * unless `bearer.<token>` matches, and selects `EVENTS_PROTOCOL` as the accepted subprotocol.
 *
 * After `hello` the client fetches `GET /api/status` for the current state; the server then sends a
 * `job.progress` with `full: true` for every running/paused job. Every message carries `seq`
 * (strictly increasing per connection) and `at` (server time). On disconnect the UI shows
 * "Engine disconnected" and never extrapolates progress.
 */
export const EVENTS_PROTOCOL = 'dit-events.v1';
export const EVENTS_BEARER_PREFIX = 'bearer.';

const base = { seq: z.number().int().nonnegative(), at: IsoUtcSchema };

export const NotificationSchema = z.object({
  id: z.string().min(1),
  level: z.enum(['info', 'success', 'warning', 'error']),
  kind: z.enum([
    'job-completed',
    'job-failed',
    'file-failed',
    'safe-to-format',
    'destination-suspended',
    'sync-pending',
    'plan-expired',
    'health-check-due',
    'other',
  ]),
  title: z.string(),
  body: z.string(),
  jobId: JobIdSchema.nullable(),
});
export type Notification = z.infer<typeof NotificationSchema>;

export const ServerEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...base,
    type: z.literal('hello'),
    serverVersion: z.string(),
    protocol: z.literal(1),
  }),
  /** A source appeared or changed (scan progress, health). Same payload for both. */
  z.object({ ...base, type: z.literal('source.attached'), source: SourceSchema }),
  z.object({ ...base, type: z.literal('source.updated'), source: SourceSchema }),
  /** A destination appeared or changed (free space, warnings). */
  z.object({ ...base, type: z.literal('destination.attached'), destination: DestinationSchema }),
  z.object({ ...base, type: z.literal('destination.updated'), destination: DestinationSchema }),
  /** A source or destination volume went away (unplugged / ejected). */
  z.object({ ...base, type: z.literal('device.detached'), volumeKey: VolumeKeySchema }),
  z.object({
    ...base,
    type: z.literal('job.state'),
    jobId: JobIdSchema,
    state: JobStateSchema,
    previous: JobStateSchema.nullable(),
    reason: z.string().nullable(),
  }),
  /** ≤ 10 per second per job. */
  z.object({ ...base, type: z.literal('job.progress'), snapshot: ProgressSnapshotSchema }),
  z.object({ ...base, type: z.literal('single-copy'), summary: SingleCopySummarySchema }),
  z.object({ ...base, type: z.literal('plan.expired'), planId: PlanIdSchema, reason: z.string() }),
  z.object({
    ...base,
    type: z.literal('sync.status'),
    projectId: ProjectIdSchema,
    replicas: z.array(ReplicaSchema),
  }),
  z.object({ ...base, type: z.literal('notification'), notification: NotificationSchema }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;
export type ServerEventType = ServerEvent['type'];

/** Maximum progress snapshots per second per job. */
export const MAX_PROGRESS_HZ = 10;
