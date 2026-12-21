// Host ports forwarded into the sandbox container (podman --publish). The host user chooses
// them in the project configuration (`ports`), per slot (`slots.NAME.ports`) or per launch
// (`pis --ports`); the agent cannot open ports. Default bind is the host's 127.0.0.1, so only
// this computer reaches them; `lan:` binds all host interfaces on explicit request.
import net from 'node:net';
import { assert } from './util.js';

export const MAX_PORTS = 32;
const SPEC = /^(?:(lan):)?([0-9]{1,5})(?::([0-9]{1,5}))?$/;

export const PORTS_HELP =
  'PORT (same number on both sides), HOST:CONTAINER (your port first, like podman/docker -p), lan:… to allow other computers';

/** "5173" | 5173 | "8080:3000" | "lan:8080" | "lan:8080:3000" -> { host, container, lan }. */
export function parsePort(spec) {
  const text = typeof spec === 'number' ? String(spec) : spec;
  const match = typeof text === 'string' ? SPEC.exec(text.trim()) : null;
  assert(match, `Invalid port "${String(spec).slice(0, 40)}": use ${PORTS_HELP}.`);
  const [, lan, first, second] = match;
  const host = Number(first);
  const container = Number(second ?? first);
  assert(
    host >= 1024 && host <= 65535,
    `Host port ${host} must be 1024-65535 (rootless Podman cannot open lower ports).`,
  );
  assert(container >= 1 && container <= 65535, `Container port ${container} must be 1-65535.`);
  return { host, container, lan: Boolean(lan) };
}

/** A list from configuration; refuses duplicate host ports. */
export function parsePorts(items, label = 'ports') {
  assert(Array.isArray(items), `${label} must be a list such as [5173, "8080:3000"].`);
  assert(items.length <= MAX_PORTS, `${label} allows at most ${MAX_PORTS} ports.`);
  const ports = items.map(parsePort);
  const seen = new Set();
  for (const { host } of ports) {
    assert(!seen.has(host), `${label}: host port ${host} is listed twice.`);
    seen.add(host);
  }
  return ports;
}

/** pis --ports "5173,40034:2034" */
export const parsePortsOption = (value) => parsePorts(value.split(','), '--ports');

/** Configured ports plus the per-launch ones; a launch entry replaces one with the same host port. */
export function mergePorts(configured = [], extra = []) {
  const byHost = new Map(configured.map((port) => [port.host, port]));
  for (const port of extra) byHost.set(port.host, port);
  return [...byHost.values()];
}

export function publishArgs(ports) {
  return ports.flatMap(({ host, container, lan }) => [
    '--publish',
    `${lan ? '0.0.0.0' : '127.0.0.1'}:${host}:${container}/tcp`,
  ]);
}


/** Told to the agent so it serves on the right port and on all container interfaces. */
export function portsInstructions(ports) {
  if (!ports.length) return undefined;
  const list = ports
    .map(
      ({ host, container, lan }) =>
        `container port ${container} -> the user's ${lan ? `port ${host} (also reachable from their network)` : `http://localhost:${host}`}`,
    )
    .join('; ');
  return `[pis] The user forwarded these ports into this sandbox: ${list}. Only these ports are reachable from outside; nothing else is. Servers the user should open must listen on 0.0.0.0 (all interfaces) inside the container, not only on 127.0.0.1, e.g. vite --host 0.0.0.0 --port 5173 or python3 -m http.server 8000 --bind 0.0.0.0. When you start one, tell the user the host address to open (the user's port, not the container's when they differ).`;
}

/** Clear error before Podman's own when a host port is taken (another pis, a dev server…). */
export async function assertPortsFree(ports, { listen = probe } = {}) {
  for (const port of ports) {
    const error = await listen(port.lan ? '0.0.0.0' : '127.0.0.1', port.host);
    assert(
      !error,
      error === 'EADDRINUSE'
        ? `Port ${port.host} is already in use on this computer (another pis agent or program). Choose another, e.g. --ports ${port.host + 1}:${port.container}.`
        : `Cannot open port ${port.host} on this computer (${error}).`,
    );
  }
}

function probe(address, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (error) => resolve(error.code || 'error'));
    server.listen({ host: address, port, exclusive: true }, () => server.close(() => resolve(null)));
  });
}
