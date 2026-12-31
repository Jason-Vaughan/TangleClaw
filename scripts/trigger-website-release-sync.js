#!/usr/bin/env node
'use strict';

/**
 * Send one release notification after the caller verifies a newly published
 * tag against the tested commit. This helper is not wired into release.yml.
 * Before activation the receiver must atomically claim the repo/tag key,
 * reconcile interrupted work and reject a different SHA for the same key.
 *
 * node scripts/trigger-website-release-sync.js --tag vX.Y.Z --version X.Y.Z --sha <tested-commit>
 * Exit 0 for accepted or explicitly skipped, 2 for invalid input, 1 for
 * configured failure. Neither acceptance nor a skip verifies website sync.
 */
const https = require('node:https');

const DESTINATION = 'Jason-Vaughan/TangleClaw-Website';
const ENDPOINT = `https://api.github.com/repos/${DESTINATION}/dispatches`;
const TIMEOUT_MS = 10_000;

/** Require each named argument exactly once. Never reflect an argument in logs. */
function parseArgs(argv) {
  if (argv.length !== 6) return null;
  const input = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--tag', '--version', '--sha'].includes(argv[i])) return null;
    const name = argv[i].slice(2);
    if (Object.hasOwn(input, name)) return null;
    input[name] = argv[i + 1];
  }
  return input;
}

/** Keep the key independent of the commit so a retag cannot create a second key. */
function buildDispatch(input) {
  if (!input) return null;
  const { tag, version, sha } = input;
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
      || tag !== `v${version}` || typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha) || /^0+$/.test(sha)) return null;
  return {
    event_type: 'tangleclaw-release-sync',
    client_payload: { tag, version, sha: sha.toLowerCase(), key: `${DESTINATION}@${tag}` }
  };
}

/**
 * One direct POST. A wall-clock deadline covers DNS and connection setup too.
 * Do not follow redirects, read response bodies or retry ambiguous deliveries.
 */
function postDispatch(token, payload, request) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request(ENDPOINT, {
      method: 'POST',
      agent: false,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'TangleClaw-release-sync',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    });
    const timer = setTimeout(() => {
      reject(new Error('dispatch deadline exceeded'));
      req.destroy();
    }, TIMEOUT_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.once('response', (res) => {
      clearTimeout(timer);
      resolve(res.statusCode);
      res.destroy();
    });
    req.end(body);
  });
}

/** Dependency injection is for offline tests only. The CLI accepts no routing options. */
async function main(argv, env, io, request = https.request) {
  const payload = buildDispatch(parseArgs(argv));
  if (!payload) {
    io.stderr.write('Invalid release. Expected --tag vX.Y.Z --version X.Y.Z --sha <full tested commit>.\n');
    return 2;
  }
  const token = env.WEBSITE_SYNC_TOKEN;
  if (token === undefined || token === '') {
    io.stdout.write('Website dispatch skipped. WEBSITE_SYNC_TOKEN is absent. Sync unverified.\n');
    return 0;
  }
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) {
    io.stderr.write('Invalid website dispatch configuration. Sync unverified.\n');
    return 1;
  }
  try {
    const status = await postDispatch(token, payload, request);
    if (status === 204) {
      io.stdout.write('Website dispatch accepted. Sync and publication unverified.\n');
      return 0;
    }
    io.stderr.write('Website dispatch did not return the expected acknowledgement. Sync unverified.\n');
  } catch {
    io.stderr.write('Website dispatch failed. Delivery unverified.\n');
  }
  return 1;
}

if (require.main === module) {
  main(process.argv.slice(2), process.env, process).then((code) => { process.exitCode = code; });
}

module.exports = { buildDispatch, main };
