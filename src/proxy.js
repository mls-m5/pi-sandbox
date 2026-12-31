import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Transform, pipeline } from 'node:stream';
import { zstdDecompressSync } from 'node:zlib';
import { codexClaims, dummyCodexToken } from './codex-auth.js';
import { assert } from './util.js';
import { validateOllamaBaseUrl } from './api-auth.js';
import { codexUsageSummary } from './codex-usage.js';
export { codexUsageSummary } from './codex-usage.js';

export const OPENAI_UPSTREAM = 'https://api.openai.com';
export const CODEX_UPSTREAM = 'https://chatgpt.com';
export const BERGET_UPSTREAM = 'https://api.berget.ai';
export const MISTRAL_UPSTREAM = 'https://api.mistral.ai';
export const ANTHROPIC_UPSTREAM = 'https://api.anthropic.com';
export const DEFAULT_PROXY = {
  provider: 'openai-codex',
  models: [],
  maxRequests: 1000,
  maxConcurrent: 4,
};
const API_ROUTES = new Set(['POST /v1/responses', 'POST /v1/chat/completions', 'GET /v1/models']);
const BERGET_ROUTES = new Set(['POST /v1/chat/completions']);
// Anthropic Messages API (API-key billing, e.g. the monthly credits of a Max plan). The query
// form is what the Anthropic SDK sends for beta features.
const ANTHROPIC_ROUTES = new Set(
  ['/v1/messages', '/v1/messages/count_tokens'].flatMap((route) => [
    `POST ${route}`,
    `POST ${route}?beta=true`,
  ]),
);
const CODEX_ROUTES = new Set(['POST /backend-api/codex/responses', 'GET /backend-api/wham/usage']);

function credentialFor(provider, apiKey) {
  if (provider === 'ollama') {
    assert(apiKey === undefined, 'Local Ollama does not accept a host API key.');
    return {};
  }
  if (provider === 'openai-codex') return { apiKey, ...codexClaims(apiKey) };
  // Console keys only (sk-ant-api…, sk-ant-usr…): subscription OAuth tokens are for Claude Code alone.
  if (provider === 'anthropic')
    assert(
      typeof apiKey === 'string' && !/^sk-ant-(oat|ort)/.test(apiKey),
      'The anthropic provider refuses Claude subscription tokens (sk-ant-oat...); use a Console API key.',
    );
  assert(
    typeof apiKey === 'string' &&
      apiKey.length >= 8 &&
      apiKey.length <= 4096 &&
      /^[\x21-\x7e]+$/.test(apiKey),
    'Missing or invalid host API key.',
  );
  return { apiKey };
}

// Holds a short suffix between chunks so even a split credential is never emitted.
export class SecretRedactor extends Transform {
  constructor(secret, maxBytes = 64 * 1024 * 1024) {
    super();
    this.secret = Buffer.from(secret);
    this.pending = Buffer.alloc(0);
    this.bytes = 0;
    this.maxBytes = maxBytes;
    this.prefix = new Uint32Array(this.secret.length);
    for (let i = 1, matched = 0; i < this.secret.length; i++) {
      while (matched && this.secret[i] !== this.secret[matched]) matched = this.prefix[matched - 1];
      if (this.secret[i] === this.secret[matched]) matched++;
      this.prefix[i] = matched;
    }
  }
  _transform(chunk, encoding, callback) {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) return callback(new Error('Response limit exceeded.'));
    this.pending = Buffer.concat([this.pending, chunk]);
    let index;
    while ((index = this.pending.indexOf(this.secret)) !== -1) {
      this.push(this.pending.subarray(0, index));
      this.push('[REDACTED]');
      this.pending = this.pending.subarray(index + this.secret.length);
    }
    // Retain only a suffix matching a secret prefix, not an entire JWT's worth
    // of normal SSE bytes. KMP bounds the work and preserves first-token latency.
    let keep = 0;
    const tail = this.pending.subarray(Math.max(0, this.pending.length - this.secret.length + 1));
    for (const byte of tail) {
      while (keep && byte !== this.secret[keep]) keep = this.prefix[keep - 1];
      if (byte === this.secret[keep]) keep++;
    }
    const safeLength = this.pending.length - keep;
    if (safeLength > 0) {
      this.push(this.pending.subarray(0, safeLength));
      this.pending = this.pending.subarray(safeLength);
    }
    callback();
  }
  _flush(callback) {
    this.push(this.pending);
    callback();
  }
}

/** Only the API version and beta feature names pass through, in their documented shapes. */
export function anthropicHeaders(headers) {
  const version = headers['anthropic-version'];
  const beta = headers['anthropic-beta'];
  return {
    'anthropic-version':
      typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) ? version : '2023-06-01',
    ...(typeof beta === 'string' && beta.length <= 1024 && /^[A-Za-z0-9._-]+(?:,\s*[A-Za-z0-9._-]+)*$/.test(beta)
      ? { 'anthropic-beta': beta }
      : {}),
  };
}

function reply(res, status, message) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    connection: 'close',
  });
  res.end(JSON.stringify({ error: { message, type: 'pis_proxy_error' } }));
}

function body(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0,
      chunks = [],
      failed = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes && !failed) {
        failed = true;
        chunks = [];
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
      }
      if (!failed) chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', () => reject(new Error('Request interrupted.')));
    req.on('aborted', () => reject(new Error('Request interrupted.')));
  });
}

/** Host-only credential service. Production callers use fixed OpenAI/Berget
 * destinations, a validated custom API profile, or explicit literal-loopback
 * Ollama (no upstream credentials). The
 * upstream parameter and limit overrides exist only for local fake-service tests.
 * No headers, URLs, payloads, or credentials are logged or included in errors.
 */
export async function startOpenAIProxy({
  socketPath,
  apiKey,
  provider = 'openai',
  getCredentials,
  onUpstreamStatus,
  token,
  models = [],
  maxRequests = 1000,
  maxConcurrent = 4,
  upstream,
  upstreamBaseUrl,
  lookup,
  maxBodyBytes = 16 * 1024 * 1024,
  timeoutMs = 300_000, // without any upstream data (waiting for the answer, or a stalled stream)
  maxDurationMs = 2 * 60 * 60_000, // a whole request, however long it keeps streaming
}) {
  assert(
    ['openai', 'openai-codex', 'berget', 'mistral', 'custom', 'ollama', 'anthropic'].includes(
      provider,
    ),
    'Unsupported proxy provider.',
  );
  const localOllama = provider === 'ollama';
  if (localOllama) {
    assert(
      !upstream && !lookup && !getCredentials,
      'Local Ollama cannot override transport or credential lookup.',
    );
    assert(
      upstreamBaseUrl && validateOllamaBaseUrl(upstreamBaseUrl) === upstreamBaseUrl,
      'Local Ollama requires an explicit canonical loopback /v1 profile URL.',
    );
    assert(
      Array.isArray(models) &&
        models.length > 0 &&
        models.every((model) => typeof model === 'string' && model.length > 0),
      'Local Ollama requires a nonempty configured model allowlist.',
    );
  }
  const initialCredential = credentialFor(provider, apiKey);
  token ??=
    provider === 'openai-codex' ? dummyCodexToken() : `sk-pis-${randomBytes(32).toString('hex')}`;
  assert(
    typeof token === 'string' && token.length >= 16 && token !== apiKey,
    'Invalid proxy capability.',
  );
  const routes =
    provider === 'openai-codex'
      ? CODEX_ROUTES
      : provider === 'anthropic'
        ? ANTHROPIC_ROUTES
        : ['berget', 'mistral', 'custom', 'ollama'].includes(provider)
        ? BERGET_ROUTES
        : API_ROUTES;
  const fixedBase =
    provider === 'openai-codex'
      ? CODEX_UPSTREAM
      : provider === 'berget'
        ? `${BERGET_UPSTREAM}/v1`
        : provider === 'mistral'
          ? `${MISTRAL_UPSTREAM}/v1`
          : provider === 'anthropic'
            ? `${ANTHROPIC_UPSTREAM}/v1`
            : `${OPENAI_UPSTREAM}/v1`;
  const targetBase = upstreamBaseUrl || fixedBase;
  const origin = new URL(upstream || targetBase);
  const testUpstream = Boolean(upstream);
  assert(
    !origin.username && !origin.password && !origin.search && !origin.hash,
    'Upstream URL is invalid.',
  );
  assert(
    origin.protocol === 'https:' ||
      ((testUpstream || localOllama) &&
        origin.protocol === 'http:' &&
        ['127.0.0.1', ...(localOllama ? ['[::1]'] : [])].includes(origin.hostname)),
    'Upstream requires HTTPS or an explicitly configured local Ollama endpoint.',
  );
  if (provider === 'openai-codex')
    assert(origin.pathname === '/', 'Codex upstream must be an origin.');
  else if (!testUpstream)
    assert(
      /^\/(?:[A-Za-z0-9._~-]+\/)*v1$/.test(origin.pathname),
      'API upstream must use a safe /v1 base path.',
    );
  else assert(origin.pathname === '/', 'Fake upstream must be an origin.');
  const apiBasePath =
    provider === 'openai-codex'
      ? ''
      : testUpstream
        ? upstreamBaseUrl
          ? new URL(upstreamBaseUrl).pathname
          : '/v1'
        : origin.pathname;
  const upstreamLookup = lookup ? { lookup } : {};
  // Do not let host HTTP_PROXY/global-agent settings turn loopback into a remote hop.
  const localAgent = localOllama
    ? new http.Agent({ keepAlive: false, maxSockets: maxConcurrent, proxyEnv: {} })
    : undefined;
  const expected = Buffer.from(`Bearer ${token}`);
  const active = new Set(),
    sockets = new Set();
  let concurrent = 0,
    used = 0;

  async function handle(req, res) {
    // The Anthropic SDK sends an API key as x-api-key rather than a bearer header.
    const supplied = Buffer.from(
      provider === 'anthropic' && typeof req.headers['x-api-key'] === 'string'
        ? `Bearer ${req.headers['x-api-key']}`
        : req.headers.authorization || '',
    );
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return reply(res, 401, 'Invalid proxy capability.');
    // Exact raw path matching rejects queries, absolute URLs, traversal, and alternate destinations.
    if (!routes.has(`${req.method} ${req.url}`)) return reply(res, 403, 'Endpoint not allowed.');
    if (concurrent >= maxConcurrent) return reply(res, 429, 'Proxy concurrency limit reached.');
    if (used >= maxRequests) return reply(res, 429, 'Proxy request budget exhausted.');
    concurrent++;
    const controller = new AbortController();
    // Long answers (big compactions, long reasoning) stream for many minutes: only silence
    // or the overall cap ends a request.
    const expire = () => {
      reply(res, 504, 'Upstream request timed out.');
      outgoing?.destroy();
    };
    let timeout;
    const arm = () => {
      clearTimeout(timeout);
      timeout = setTimeout(expire, timeoutMs);
      timeout.unref();
    };
    arm();
    const deadline = setTimeout(expire, maxDurationMs);
    deadline.unref();
    let outgoing;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(deadline);
      concurrent--;
      controller.abort();
      if (outgoing) {
        active.delete(outgoing);
        outgoing.destroy();
      }
    };
    res.once('close', finish);
    try {
      let payload,
        stateful = false;
      if (req.method === 'POST') {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
          return reply(res, 415, 'JSON content type required.');
        payload = await body(req, maxBodyBytes);
        const encoding = req.headers['content-encoding'];
        if (encoding && encoding !== 'identity') {
          if (provider !== 'openai-codex' || encoding !== 'zstd')
            return reply(res, 415, 'Unsupported request encoding.');
          try {
            payload = zstdDecompressSync(payload, { maxOutputLength: maxBodyBytes });
          } catch {
            return reply(res, 413, 'Invalid or oversized compressed request.');
          }
        }
        let parsed;
        try {
          parsed = JSON.parse(payload.toString('utf8'));
        } catch {
          return reply(res, 400, 'Invalid JSON request.');
        }
        if (!parsed || typeof parsed.model !== 'string' || !parsed.model)
          return reply(res, 400, 'A model is required.');
        if (models.length && !models.includes(parsed.model))
          return reply(res, 403, 'Model not allowed.');
        stateful = Boolean(
          parsed.previous_response_id || parsed.conversation || parsed.conversation_id,
        );
      }
      if (finished || res.destroyed || res.writableEnded) return;
      // Recheck after asynchronous body collection so parallel uploads cannot overspend the request count.
      if (used >= maxRequests) return reply(res, 429, 'Proxy request budget exhausted.');
      used++;
      let credential = initialCredential;
      if (getCredentials) {
        try {
          credential = credentialFor(
            provider,
            (
              await getCredentials(controller.signal, {
                method: req.method,
                path: req.url,
                stateful,
              })
            ).apiKey,
          );
        } catch (error) {
          if (provider === 'openai-codex' && error?.code === 'PIS_CODEX_STATEFUL')
            return reply(
              res,
              409,
              'Codex account switch requires a full-context request; nothing was replayed.',
            );
          if (provider === 'openai-codex' && error?.code === 'PIS_CODEX_QUOTA')
            return reply(
              res,
              429,
              'Codex quota exhausted: no verified available account in the host pool.',
            );
          return reply(
            res,
            503,
            'Host credentials unavailable. For Codex, run pis --login-codex on the host.',
          );
        }
      }
      if (finished || res.destroyed || res.writableEnded) return;
      const sessionHeaders = {};
      if (provider === 'openai-codex') {
        for (const name of ['session-id', 'x-client-request-id']) {
          if (
            typeof req.headers[name] === 'string' &&
            /^[A-Za-z0-9._:-]{1,128}$/.test(req.headers[name])
          )
            sessionHeaders[name] = req.headers[name];
        }
      }
      const request = origin.protocol === 'https:' ? https.request : http.request;
      const targetPath =
        provider === 'openai-codex'
          ? req.url
          : `${apiBasePath.replace(/\/$/, '')}${req.url.slice(3)}`;
      outgoing = request(
        new URL(targetPath, origin.origin),
        {
          method: req.method,
          ...upstreamLookup,
          ...(localAgent ? { agent: localAgent } : {}),
          headers: {
            ...(provider === 'anthropic'
              ? { 'x-api-key': credential.apiKey, ...anthropicHeaders(req.headers) }
              : !localOllama
                ? { authorization: `Bearer ${credential.apiKey}` }
                : {}),
            ...(provider === 'openai-codex'
              ? {
                  'chatgpt-account-id': credential.accountId,
                  originator: 'pi',
                  'openai-beta': 'responses=experimental',
                  ...sessionHeaders,
                }
              : {}),
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'accept-encoding': 'identity',
            'user-agent':
              req.url === '/backend-api/wham/usage' ? 'codex-cli' : 'pis-credential-proxy/0.1',
            ...(payload ? { 'content-length': payload.length } : {}),
          },
          // No client-supplied Host, organization, project, cookies, proxy, or forwarding headers.
        },
        async (upstreamResponse) => {
          const status = upstreamResponse.statusCode || 502;
          if (status < 200 || status >= 300) {
            upstreamResponse.destroy();
            try {
              onUpstreamStatus?.({ status, credential });
            } catch {
              /* Never retry/replay on callback failure. */
            }
            // In particular, never follow redirects or expose upstream error bodies/headers.
            return reply(
              res,
              status >= 400 && status <= 599 ? status : 502,
              `Provider upstream returned status ${status}.`,
            );
          }
          if (
            upstreamResponse.headers['content-encoding'] &&
            upstreamResponse.headers['content-encoding'] !== 'identity'
          ) {
            upstreamResponse.destroy();
            return reply(res, 502, 'Unsupported upstream content encoding.');
          }
          if (req.url === '/backend-api/wham/usage') {
            try {
              const summary = codexUsageSummary(
                JSON.parse((await body(upstreamResponse, 128 * 1024)).toString('utf8')),
              );
              if (!res.destroyed && !res.writableEnded) {
                res.writeHead(200, {
                  'content-type': 'application/json',
                  'cache-control': 'no-store',
                });
                res.end(JSON.stringify(summary));
              }
            } catch {
              reply(res, 502, 'Invalid Codex usage response.');
            }
            return;
          }
          res.writeHead(status, {
            'content-type': String(upstreamResponse.headers['content-type']).startsWith(
              'text/event-stream',
            )
              ? 'text/event-stream'
              : 'application/json',
            'cache-control': 'no-store',
          });
          const activity = new Transform({
            transform(chunk, _encoding, done) {
              arm();
              done(null, chunk);
            },
          });
          pipeline(upstreamResponse, activity, new SecretRedactor(credential.apiKey || token), res, () =>
            finish(),
          );
        },
      );
      active.add(outgoing);
      outgoing.on('error', () => reply(res, 502, 'Provider upstream connection failed.'));
      outgoing.end(payload);
    } catch (error) {
      reply(
        res,
        error.status || 400,
        error.status === 413 ? 'Request body too large.' : 'Invalid or interrupted request.',
      );
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => reply(res, 502, 'Proxy request failed.'));
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.maxHeadersCount = 50;
  server.maxConnections = 128;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  fs.chmodSync(socketPath, 0o600);
  return {
    token,
    async close() {
      for (const outgoing of active) outgoing.destroy();
      localAgent?.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(socketPath, { force: true });
    },
  };
}
