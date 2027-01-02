'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const backendDirectory = path.resolve(__dirname, '..');

function loadAuthSecrets(environment) {
  return spawnSync(process.execPath, ['-e', "require('./lib/authSecrets')"], {
    cwd: backendDirectory,
    encoding: 'utf8',
    env: { ...process.env, ...environment },
  });
}

test('production refuses to start without a secure JWT_SECRET and explains the Render setting', () => {
  const result = loadAuthSecrets({ NODE_ENV: 'production', JWT_SECRET: '' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JWT_SECRET is required in production/);
  assert.match(result.stderr, /Render service environment/);
});

test('production rejects placeholder JWT secrets', () => {
  const result = loadAuthSecrets({
    NODE_ENV: 'production',
    JWT_SECRET: 'replace-this-with-a-random-string-that-is-long-enough',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /non-placeholder value/);
});

test('production accepts a configured high-entropy JWT secret without printing it', () => {
  const result = spawnSync(process.execPath, ['-e', "const keys=require('./lib/authSecrets'); process.stdout.write(String(keys.JWT_SECRET.length >= 32))"], {
    cwd: backendDirectory,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      JWT_SECRET: 'unit-test-random-secret-that-is-longer-than-thirty-two-characters',
      CONNECTOR_JWT_SECRET: '',
      ADMIN_JWT_SECRET: '',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'true');
});
