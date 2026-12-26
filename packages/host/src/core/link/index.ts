/**
 * Link on the host: the device sign-in (`device.ts`), the Link API routes with their event stream (`routes.ts`), the
 * outbox feed (`outbox.ts`), what is new for a computer that syncs from time to time (`changes.ts`), presence (`presence.ts`), the owner's agent as pages know it (`owner-agent.ts`) and what the routes need from the platform (`services.ts`).
 */

export * from './services.ts';
export * from './presence.ts';
export * from './outbox.ts';
export * from './owner-agent.ts';
export * from './device.ts';
export * from './routes.ts';
export * from './delivery.ts';
export * from './changes.ts';
