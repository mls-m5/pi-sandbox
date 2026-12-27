#!/usr/bin/env node

async function start() {
  if (['--server', '--connect', '--forward'].includes(process.argv[2])) {
    console.error(
      `pis: ${process.argv[2]} (the web interface) was moved to legacy/ and is no longer maintained. See legacy/README.md.`,
    );
    process.exitCode = 2;
    return;
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new Error(
      `Node.js 22.19 or newer is required; found ${process.versions.node} (${process.execPath}). Put a compatible Node on PATH, then run pis again.`,
    );
  }
  // Check the runtime before loading modules that use newer Node built-ins.
  const { main } = await import('../src/cli.js');
  process.exitCode = await main();
}

start().catch(async (error) => {
  console.error(`pis: ${error.message}`);
  process.exitCode = 1;
  // A background agent has no terminal to show this in; keep it for pis --ps / --attach.
  if (process.env.PIS_SESSION)
    try {
      (await import('../src/sessions.js')).recordSessionError(process.env.PIS_SESSION, error.message);
    } catch {}
});
