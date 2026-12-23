import { z } from 'zod';

/** Bumped whenever a wire-incompatible change is made to any message schema. */
export const PROTOCOL_VERSION = 1;

/**
 * First message sent by either side of the UI <-> agent WebSocket so both can
 * refuse to talk to an incompatible peer. The full message catalogue arrives in later phases.
 */
export const HelloMessage = z.object({
  type: z.literal('hello'),
  protocolVersion: z.number().int().positive(),
  role: z.enum(['ui', 'agent', 'cli']),
});
export type HelloMessage = z.infer<typeof HelloMessage>;

export function isCompatibleHello(msg: HelloMessage): boolean {
  return msg.protocolVersion === PROTOCOL_VERSION;
}

export * from './handoff.js';
export * from './insight.js';
export * from './messages.js';
