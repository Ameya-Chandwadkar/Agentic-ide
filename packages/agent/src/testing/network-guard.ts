/**
 * Vitest setup file: fails any agent-package test that opens a network connection (or DNS lookup)
 * to a host other than the local machine. Enforces the "zero network except the local model
 * endpoint" rule for everything the agent does in-process.
 */
import dns from 'node:dns';
import net from 'node:net';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1', '0.0.0.0']);

export const blockedHosts: string[] = [];

export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host.toLowerCase()) || host.toLowerCase().endsWith('.localhost');
}

function block(host: string): never {
  blockedHosts.push(host);
  throw new Error(`Network guard: outbound connection to "${host}" is not allowed in agent code.`);
}

/** Extracts the target host from the overloaded `socket.connect(...)` arguments; undefined = IPC. */
function targetHost(args: readonly unknown[]): string | undefined {
  const [first, second] = args;
  if (typeof first === 'object' && first !== null) {
    if ('path' in first && typeof first.path === 'string') return undefined; // unix socket / named pipe
    return 'host' in first && typeof first.host === 'string' ? first.host : 'localhost';
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return typeof second === 'string' ? second : 'localhost';
  }
  return undefined; // connect(path): IPC
}

const originalConnect = net.Socket.prototype.connect;
function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
  const host = targetHost(args);
  if (host !== undefined && !isLocalHost(host)) block(host);
  return Reflect.apply(originalConnect, this, args) as net.Socket;
}
net.Socket.prototype.connect = guardedConnect as typeof originalConnect;

const originalLookup = dns.lookup;
function guardedLookup(this: unknown, ...args: unknown[]): unknown {
  const host = args[0];
  if (typeof host === 'string' && !isLocalHost(host)) block(host);
  return Reflect.apply(originalLookup, this, args);
}
dns.lookup = guardedLookup as typeof originalLookup;

const originalPromiseLookup = dns.promises.lookup;
function guardedPromiseLookup(this: unknown, ...args: unknown[]): unknown {
  const host = args[0];
  if (typeof host === 'string' && !isLocalHost(host)) block(host);
  return Reflect.apply(originalPromiseLookup, this, args);
}
dns.promises.lookup = guardedPromiseLookup as typeof originalPromiseLookup;
