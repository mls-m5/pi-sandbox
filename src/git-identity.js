// Host Git identity defaults for the sandbox.
//
// Only user.name and user.email are read from the host's global Git configuration (argument
// arrays, never a shell). They are written to a small pis-owned file that the container sees
// read-only as Git's *system* configuration (GIT_CONFIG_SYSTEM). That is Git's lowest
// precedence level, so the sandbox's own ~/.gitconfig and repository-local settings always win.
// Nothing else from the host configuration (credential helpers, signing, includes, hooks,
// URL rewrites) is copied.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWrite } from './util.js';

export const GIT_IDENTITY_FILE = '/pis/git/identity.gitconfig';
const HOST_GIT = '/usr/bin/git';
const MAX_BYTES = 256;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const KEYS = { name: 'user.name', email: 'user.email' };

/** Read one global host Git value; returns undefined when unset, unreadable or Git is missing. */
export function readHostValue(key, { git = HOST_GIT, env = process.env } = {}) {
  const result = spawnSync(git, ['config', '--global', '--includes', '--get', key], {
    cwd: os.homedir(),
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3_000,
    maxBuffer: 16 * 1024,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return undefined;
  return result.stdout.replace(/\r?\n$/, '');
}

/** Returns a cleaned value, or undefined when it should not be forwarded. */
export function cleanIdentityValue(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || CONTROL.test(trimmed) || Buffer.byteLength(trimmed) > MAX_BYTES) return undefined;
  return trimmed;
}

/** { name?, email? } from the host's global Git configuration; missing values are omitted. */
export function hostGitIdentity({ read = readHostValue } = {}) {
  const identity = {};
  for (const [field, key] of Object.entries(KEYS)) {
    const value = cleanIdentityValue(read(key));
    if (value !== undefined) identity[field] = value;
  }
  return identity;
}

function quote(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Git config text for the identity. A system config already in the image is still honoured. */
export function identityConfigText(identity) {
  const lines = ['# Written by pis at launch from the host global Git user.name/user.email.'];
  lines.push('# Lowest precedence: sandbox ~/.gitconfig and repository settings override it.');
  lines.push('[user]');
  if (identity.name) lines.push(`\tname = ${quote(identity.name)}`);
  if (identity.email) lines.push(`\temail = ${quote(identity.email)}`);
  // Later values win, so settings deliberately placed in the image's /etc/gitconfig stay in force.
  lines.push('[include]', '\tpath = /etc/gitconfig', '');
  return lines.join('\n');
}

/**
 * Refresh the per-project identity file before a launch. Returns its host path, or undefined
 * when disabled or the host has no usable identity (any stale file is then removed).
 */
export function prepareGitIdentity(store, config, { read } = {}) {
  const file = path.join(store.projectDir(config.id), 'git-identity.gitconfig');
  const identity = config.hostGitIdentity === false ? {} : hostGitIdentity({ read });
  if (!identity.name && !identity.email) {
    fs.rmSync(file, { force: true });
    return undefined;
  }
  atomicWrite(file, identityConfigText(identity));
  return file;
}
