#!/usr/bin/env node
// Enrol this machine as a node of its local centre, and write the node agent's environment file.
//
// Run once, as root, on the machine that hosts the centre:
//
//   node scripts/enrol-node.mjs
//
// Three secrets pass through this script and none of them is printed: the owner password is read
// from the admin credentials file and used for one login; the enrolment token and the node
// credential live only in memory; the node credential is written straight into the environment
// file the agent's service unit reads (mode 600, owner root). A machine that is already enrolled
// is left alone.
//
// The capabilities declared at enrolment are what the installed agent build implements, minus
// the ones its service unit cannot deliver: the agent runs as an unprivileged transient user,
// which is not allowed to read the system journal.
/* global fetch -- Node's built-in; the script talks to the centre on this machine. */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CENTRE_URL = process.env.WH_ENROL_CENTRE_URL ?? 'http://127.0.0.1:8095';
const CREDENTIALS_FILE = '/root/.world-harness/wwos-admin.txt';
const AGENT_ENV_FILE = process.env.WH_ENROL_OUT ?? '/etc/world-harness-node.env';
const AGENT_DIR = '/srv/world-harness/app/apps/node-agent';
const NOT_UNDER_THIS_UNIT = ['server.log.read.v1'];

if (fs.existsSync(AGENT_ENV_FILE)) {
  console.log(
    `${AGENT_ENV_FILE} already exists: this machine is already enrolled, nothing changed`,
  );
  process.exit(0);
}

const scheme = new URL(CENTRE_URL).protocol;
if (scheme !== 'http:' && scheme !== 'https:') {
  console.error('the centre URL must be http or https');
  process.exit(1);
}

const admin = {};
for (const line of fs.readFileSync(CREDENTIALS_FILE, 'utf8').split(/\r?\n/)) {
  const at = line.indexOf('=');
  if (at > 0) admin[line.slice(0, at).trim()] = line.slice(at + 1).trim();
}
if (admin.username === undefined || admin.password === undefined) {
  console.error(`${CREDENTIALS_FILE} is not in the expected username=/password= form`);
  process.exit(1);
}

const json = { 'content-type': 'application/json' };
const declined = (what, status) => {
  console.error(`${what} was refused with ${status}`);
  process.exit(1);
};

const login = await fetch(`${CENTRE_URL}/api/v1/auth/login`, {
  method: 'POST',
  headers: json,
  body: JSON.stringify({ username: admin.username, password: admin.password }),
});
admin.password = undefined;
if (!login.ok) declined('the login', login.status);
const cookie = login.headers
  .getSetCookie()
  .map((part) => part.split(';')[0])
  .join('; ');
if (cookie.length === 0) declined('the login (no session was issued)', login.status);

// Short-lived on purpose: the token is spent by the enrolment below and is of no use after.
const issued = await fetch(`${CENTRE_URL}/api/v1/nodes/enrolment-tokens`, {
  method: 'POST',
  headers: { ...json, cookie },
  body: JSON.stringify({ ttl_seconds: 300 }),
});
if (!issued.ok) declined('the enrolment token', issued.status);
const enrolmentToken = (await issued.json()).token;

const agent = await import(path.join(AGENT_DIR, 'dist/main.js'));
const version = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'package.json'), 'utf8')).version;
const facts = agent.hostFacts();

let identity;
try {
  const enrolled = await fetch(`${CENTRE_URL}/api/v1/nodes/enrol`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({
      token: enrolmentToken,
      slug: randomUUID(),
      hostname: facts.hostname,
      os: facts.os,
      arch: facts.arch,
      agent_version: version,
      capabilities: agent
        .declaredCapabilities()
        .filter((capability) => !NOT_UNDER_THIS_UNIT.includes(capability.name)),
    }),
  });
  if (!enrolled.ok) declined('the enrolment', enrolled.status);
  identity = await enrolled.json();
} catch (err) {
  console.error(`enrolment failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

fs.writeFileSync(
  AGENT_ENV_FILE,
  `WH_NODE_CENTRE_URL=${CENTRE_URL}\nWH_NODE_ID=${identity.nodeId}\nWH_NODE_CREDENTIAL=${identity.credential}\n`,
  { mode: 0o600 },
);
fs.chmodSync(AGENT_ENV_FILE, 0o600);

console.log(
  `enrolled ${facts.hostname} (${facts.os} ${facts.arch}) as node ${identity.nodeId}; ` +
    `agent environment written to ${AGENT_ENV_FILE}`,
);
