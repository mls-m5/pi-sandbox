#!/usr/bin/env node
import { hashPassword, randomKey, digest } from './common.js';
import { startWebServer } from './server.js';
import { startDummyConnector } from './connector.js';
import { startProjectConnector } from './project-connector.js';
import { STARTUP_LABELS, startupFailure } from './public/startup.js';
import { resolveWebProjects } from '../src/project-rpc.js';
import { createDiagnostics } from './diagnostics.js';
import { Store } from '../../src/store.js';
import { openRegistrationStore } from './registration-store.js';
import { createServerUpdater } from './server-update.js';
import { fileURLToPath } from 'node:url';

import { readAdminPassword } from './secret-input.js';
const options = {
  port: 43128,
  agents: 2,
  piped: false,
  projects: [],
  diagnostics: false,
  standalone: false,
};
const args = process.argv.slice(2),
  seen = new Set(),
  startupController = new AbortController();
let registrationStore;
let server,
  connectors = [],
  stopping,
  startup,
  failedProjects = 0;
async function stop() {
  return (stopping ||= (async () => {
    const deadline = setTimeout(() => process.exit(1), options.projects.length ? 90_000 : 10_000);
    deadline.unref();
    startupController.abort();
    try {
      const results = await Promise.allSettled([
        ...connectors.map((connector) => connector.close()),
        ...(startup ? [startup.then((connector) => connector.close())] : []),
      ]);
      await server?.close();
      registrationStore?.close();
      if (process.connected) process.disconnect();
      if (results.some((result) => result.status === 'rejected')) process.exitCode = 1;
    } finally {
      clearTimeout(deadline);
    }
  })());
}
try {
  const mode = args.shift();
  if (!['demo', 'start'].includes(mode))
    throw new Error(
      'Usage: node web/cli.js start [--standalone | --project NAME (repeatable) | --agents 1..8] [--port PORT] [--password-stdin] [--diagnostics]',
    );
  while (args.length) {
    const flag = args.shift();
    if (seen.has(flag) && flag !== '--project') throw new Error('Duplicate option.');
    seen.add(flag);
    if (flag === '--standalone' && mode === 'start') options.standalone = true;
    else if (flag === '--allow-web-git' && mode === 'start') options.allowWebGit = true;
    else if (flag === '--password-stdin') options.piped = true;
    else if (flag === '--diagnostics') options.diagnostics = true;
    else if (flag === '--project' && mode === 'start') {
      const selector = args.shift();
      if (!selector || selector.startsWith('-') || options.projects.length >= 8)
        throw new Error('Expected a registered project name/ID (maximum eight).');
      options.projects.push(selector);
    } else if (['--port', '--agents'].includes(flag)) {
      const value = args.shift();
      if (!/^\d+$/.test(value || '')) throw new Error('Expected numeric option.');
      options[flag.slice(2)] = Number(value);
    } else throw new Error('Unknown option.');
  }
  if (options.port < 1024 || options.port > 65535 || options.agents < 1 || options.agents > 8)
    throw new Error('Invalid local demo port/agent count.');
  if (options.standalone && (options.projects.length || seen.has('--agents')))
    throw new Error('Standalone mode does not start agents.');
  if (options.allowWebGit && !options.projects.length)
    throw new Error('Web Git requires locally selected Pi projects.');
  if (options.projects.length && seen.has('--agents'))
    throw new Error('Choose real projects or dummy agents, not both.');
  let projects = [];
  if (options.projects.length) {
    try {
      projects = resolveWebProjects(options.projects);
    } catch {
      throw Object.assign(new Error('Cannot select local Pi projects.'), {
        code: 'WEB_PROJECT_SELECTION',
      });
    }
  }
  if (projects.length)
    console.error(
      'EXPERIMENTAL: Starting real registered Pi sandboxes. Saved sessions/configured extensions and browser prompts may use model quota or incur API costs. Git push approval requires explicit --allow-web-git; apt approvals and quota-auto are unavailable.',
    );
  if (options.allowWebGit)
    console.error(
      'Web Git opt-in: authenticated server admins may approve exact non-force pushes on this host after each requesting sandbox stops. No automatic agent resume or push retry.',
    );
  const diagnostic = createDiagnostics({ enabled: options.diagnostics });
  if (options.diagnostics)
    console.error(
      'Säker diagnostik aktiverad: dela bara rader med prefixet "pis web diagnostic:". Dela inte lösenordsraden, hela logg-/state-mappar eller råa nätverkssvar.',
    );
  let inheritedHash;
  if (process.send) {
    inheritedHash = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Supervisor unavailable.')), 5000);
      process.once('message', (message) => {
        clearTimeout(timer);
        if (message?.type !== 'supervisor_config') reject(new Error('Supervisor unavailable.'));
        else resolve(message.passwordHash);
      });
      process.send({ type: 'supervisor_ready' });
    });
    process.on('disconnect', () => {
      void stop();
    });
  }
  let password = inheritedHash ? undefined : await readAdminPassword({ piped: options.piped }),
    generatedPassword;
  if (password === '') {
    password = randomKey();
    generatedPassword = password;
  }
  const passwordHash = inheritedHash || (await hashPassword(password));
  password = undefined;
  if (process.send) process.send({ type: 'password_hash', passwordHash });
  const agents = options.standalone
    ? []
    : projects.length
      ? projects.map((project) => ({
          id: `pi-${project.id}`,
          label: project.label,
          kind: 'pi',
          project,
          token: randomKey(),
        }))
      : Array.from({ length: options.agents }, (_, index) => ({
          id: `dummy-${index + 1}`,
          label: `Dummy ${index + 1}`,
          kind: 'dummy',
          token: randomKey(),
        }));
  if (options.standalone) {
    try {
      registrationStore = openRegistrationStore(new Store().root, options.port);
    } catch {
      throw Object.assign(new Error('Registration storage unavailable.'), {
        code: 'WEB_REGISTRATION_STORAGE',
      });
    }
  }
  const updater = createServerUpdater({
    root: fileURLToPath(new URL('../', import.meta.url)),
    enabled: options.standalone && Boolean(process.send),
    restart: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (stopping || !process.connected) throw new Error('Supervisor unavailable.');
      process.send({ type: 'restart_server' });
      await stop();
    },
  });
  server = await startWebServer({
    updater,
    passwordHash,
    port: options.port,
    diagnostic,
    saveRegistrations: registrationStore ? (next) => registrationStore.save(next) : undefined,
    agents:
      registrationStore?.agents ||
      agents.map((agent) => ({
        id: agent.id,
        label: agent.label,
        kind: agent.kind,
        tokenHash: digest(agent.token),
      })),
  });
  if (generatedPassword !== undefined) {
    console.error(
      `Genererat tillfälligt adminlösenord (visas en gång):\n${generatedPassword}\nVarning: lösenordet syns i terminalen och kan hamna i terminalhistorik, inspelningar eller omdirigerad stderr. Det sparas inte av pis; nästa start får ett nytt om du lämnar tomt.`,
    );
    generatedPassword = undefined;
  }
  for (const agent of agents) if (agent.project) server.setStartup(agent.id, 'queued');
  if (projects.length)
    console.error(
      `Lokal Pi-webb: ${server.origin}\nWebbservern är igång. Öppna adressen och logga in redan nu för att följa agentstarten i GUI:t.\nSandbox-start kan ta flera minuter; inget startprompt skickas av anslutningen.`,
    );
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.on(signal, () => {
      void stop();
    });
  for (const agent of agents) {
    if (stopping) break;
    let phase = 'queued';
    const startedAt = Date.now();
    const onProgress = (next) => {
      phase = next;
      server.setStartup(agent.id, next);
      console.error(
        `pis web: [${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${agent.id}: ${STARTUP_LABELS[next]}`,
      );
    };
    const heartbeat = agent.project
      ? setInterval(() => {
          console.error(
            `pis web: [${Math.floor((Date.now() - startedAt) / 1000)}s] ${agent.id}: väntar fortfarande · ${STARTUP_LABELS[phase]} (ingen uppskattning av återstående tid).`,
          );
        }, 10_000)
      : undefined;
    startup = agent.project
      ? startProjectConnector({
          origin: server.origin,
          token: agent.token,
          project: agent.project,
          allowWebGit: options.allowWebGit === true,
          signal: startupController.signal,
          onProgress,
          diagnostic,
        })
      : startDummyConnector({ origin: server.origin, token: agent.token, diagnostic });
    let connector;
    try {
      connector = await startup;
    } catch (error) {
      if (!agent.project) throw error;
      startup = undefined;
      if (stopping) break;
      failedProjects++;
      const failurePhase = startupFailure(error.phase) ? error.phase : 'failed';
      if (phase !== failurePhase) onProgress(failurePhase);
      console.error(
        `pis web: ${agent.id} kunde inte startas. ${STARTUP_LABELS[failurePhase]}.\nWebbservern förblir igång på ${server.origin}; felet visas i agentlistan. Ingen automatisk omstart eller omsändning görs. Rätta orsaken på värden och starta om webbkommandot när det är säkert.`,
      );
      continue;
    } finally {
      clearInterval(heartbeat);
    }
    if (stopping) {
      await connector.close();
      break;
    }
    connectors.push(connector);
    startup = undefined;
  }
  if (!stopping && projects.length && connectors.length)
    console.error(
      `${connectors.length} Pi project connection(s) ready. Server och agentanslutningar är igång. Öppna ${server.origin}, logga in och välj projektet i listan.\nTerminalen ska nu stå kvar utan ny prompt: den håller servern igång, det är inte en väntande start.\nCtrl-C stänger server/agenter; containerstopp kan ta omkring en minut. Ej bekräftat stopp behåller projektlåset för kontroll på värden.`,
    );
  if (!stopping && failedProjects)
    console.error(
      `Webbservern är igång; ${failedProjects} projekt kunde inte startas. Öppna ${server.origin} och välj agenten för felstatus. Ctrl-C stänger servern.`,
    );
  if (!stopping && options.standalone)
    console.error(
      `Fristående lokal webbserver: ${server.origin}\nLogga in och skapa agentnycklar i webbpanelen. Agentregistreringar sparas privat per serverport och återläses vid omstart. Webbinloggningar och väntande godkännanden försvinner vid omstart.\nInga lokala agenter startas. Endast loopback; inte TLS/LAN eller en servercontainer. Ctrl-C stänger servern, inte självständiga agenter.`,
    );
  if (!stopping && !projects.length && !options.standalone)
    console.error(
      `Lokal dummy-webb: ${server.origin}\nLogga in med lösenordet du nyss valde. ${options.agents} utgående dummy-anslutningar; inga modell-anrop.\nEndast loopback. Ctrl-C stänger server och dummies. Ingen konfiguration eller historik sparas.`,
    );
} catch (error) {
  console.error(
    error.code === 'EADDRINUSE'
      ? `Webbservern kunde inte starta: port ${options.port} används redan. Välj --port 43129 eller stäng den andra servern.`
      : error.code === 'EACCES'
        ? 'Webbservern saknar behörighet att öppna den valda porten.'
        : error.code === 'WEB_REGISTRATION_STORAGE'
          ? 'Kan inte öppna privat agentregister. Kontrollera ägare/rättigheter och att ingen annan server använder registret. Efter en krasch kan ett kvarvarande registrations-PORT.json.lock behöva tas bort manuellt, men bara efter kontroll att den tidigare serverprocessen är stoppad. Radera inte registreringsfilen.'
          : error.code === 'WEB_PROJECT_SELECTION'
            ? 'Kan inte välja registrerat Pi-projekt. Kör pis --list och pis --project NAMN --check på värden; Claude, okända/dubbla projekt och ogiltig konfiguration stöds inte här.'
            : error.message?.startsWith('Usage:')
              ? error.message
              : 'Webbservern kunde inte starta. Kontrollera alternativ, web-beroenden och att lösenordet är minst 20 tecken. Inga råa fel eller inloggningsuppgifter skrivs ut.',
  );
  process.exitCode = 1;
  await stop();
}
