#!/usr/bin/env node
// Frozen legacy entry point for the web interface (formerly pis --server/--connect/--forward).
// Not maintained or tested by npm run check; see legacy/README.md.

async function start() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === '--server') {
    const { startServer } = await import('../src/server-command.js');
    process.exitCode = await startServer(rest);
  } else if (command === '--connect') {
    const { startAgent } = await import('../src/server-command.js');
    process.exitCode = await startAgent(rest);
  } else if (command === '--forward') {
    const { forwardMain } = await import('../src/forward-command.js');
    process.exitCode = await forwardMain();
  } else {
    console.error('usage: legacy/bin/pis-web.js --server|--connect|--forward [options]');
    process.exitCode = 2;
  }
}

start().catch((error) => {
  console.error(`pis: ${error.message}`);
  process.exitCode = 1;
});
