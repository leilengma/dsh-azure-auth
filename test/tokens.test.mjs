import assert from 'node:assert/strict';
import {chmod, copyFile, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {createAccount} from '../lib/account.js';
import {isAzureAuthError} from '../lib/contract.js';

const tenant = 'aaaaaaaa-0000-0000-0000-000000000001';
const otherTenant = 'bbbbbbbb-0000-0000-0000-000000000002';
const arm = 'https://management.azure.com/';
const cognitive = 'https://cognitiveservices.azure.com';
const errorCode = code => error => isAzureAuthError(error) && error.code === code;

async function connected(t) {
  const dir = await mkdtemp(join(tmpdir(), 'azure-tokens-'));
  const azPath = join(dir, 'az');
  const config = join(dir, 'account.json');
  const log = join(dir, 'commands.jsonl');
  await copyFile(new URL('fixtures/fake-az.mjs', import.meta.url), azPath);
  await chmod(azPath, 0o700);
  process.env.AZURE_AUTH_FAKE_ACCOUNT = config;
  process.env.AZURE_AUTH_FAKE_LOG = log;
  let settings = {azPath, connection: 'enabled'};
  const account = createAccount({
    read: () => settings,
    writable: () => true,
    async save(patch) { settings = {...settings, ...patch}; },
    changed() {},
  });
  t.after(async () => {
    account.dispose();
    delete process.env.AZURE_AUTH_FAKE_ACCOUNT;
    delete process.env.AZURE_AUTH_FAKE_LOG;
    await rm(dir, {recursive: true, force: true});
  });
  async function setProfile(extra = {}) {
    await writeFile(`${config}.next`, JSON.stringify({name: 'primary@example.invalid', id: tenant, subscription: tenant, ...extra}));
    await rename(`${config}.next`, config);
  }
  await setProfile();
  await account.status();
  const session = account.service.current();
  assert.ok(session);
  const commands = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args);
  const acquisitions = async () => (await commands()).filter(args => args[1] === 'get-access-token');
  return {account, session, setProfile, dir, commands, acquisitions, settings: () => settings};
}

const signal = () => new AbortController().signal;

test('Consumers reuse tokens only for the same normalized tenant and allowed Resource', async t => {
  const {session, acquisitions} = await connected(t);
  const first = await session.getToken(tenant.toUpperCase(), 'arm', signal());
  assert.equal(first.tenantId, tenant);
  assert.equal(first.resource, 'arm');
  assert.equal(first.value, 'synthetic-bearer');
  assert.equal(await session.getToken(tenant, 'arm', signal()), first);
  assert.notEqual(await session.getToken(otherTenant, 'arm', signal()), first);
  assert.notEqual(await session.getToken(tenant, 'cognitive-services', signal()), first);
  for (const [invalidTenant, invalidResource] of [['--help', 'arm'], [tenant + '\n', 'arm'], [tenant, 'constructor'], [tenant, arm]]) {
    await assert.rejects(session.getToken(invalidTenant, invalidResource, signal()), errorCode('invalid-request'));
  }
  assert.deepEqual((await acquisitions()).map(args => [args[3], args[5]]), [
    [tenant, arm], [otherTenant, arm], [tenant, cognitive],
  ]);
});

async function waitForAcquisition(acquisitions) {
  const deadline = Date.now() + 5000;
  while (!(await acquisitions()).length) {
    assert.ok(Date.now() < deadline, 'Azure CLI did not start token acquisition');
    await delay(20);
  }
}

test('two Consumers share acquisition and account checks even if one caller aborts', async t => {
  const {session, setProfile, dir, commands, acquisitions} = await connected(t);
  const gate = join(dir, 'token-gate');
  await setProfile({token: {gate}});
  const caller = new AbortController();
  const reason = new Error('left the page');
  const a = assert.rejects(session.getToken(tenant.toUpperCase(), 'arm', caller.signal), error => error === reason);
  const b = session.getToken(tenant, 'arm', signal());
  await waitForAcquisition(acquisitions);
  caller.abort(reason);
  await a;
  const late = session.getToken(tenant, 'arm', signal());
  await writeFile(gate, '');
  const token = await b;
  assert.equal(token.value, 'synthetic-bearer');
  assert.equal(await late, token);
  assert.equal((await acquisitions()).length, 1);
  assert.deepEqual((await commands()).map(args => args[1] ?? args[0]), [
    '--version', 'show', 'show', 'get-access-token', 'show',
  ]);
});

test('a token with at most five minutes remaining is not reused, and invalidating it leaves its replacement cached', async t => {
  const {session, setProfile, acquisitions} = await connected(t);
  await setProfile({token: {ttl: 300}});
  const read = () => session.getToken(tenant, 'arm', signal());
  const old = await read();
  await setProfile();
  const replacement = await read();
  assert.notEqual(replacement, old);
  assert.equal(replacement.value, old.value, 'Azure CLI can return the same bearer on reacquisition');
  session.invalidateToken(old);
  assert.equal(await read(), replacement);
  session.invalidateToken(replacement);
  assert.notEqual(await read(), replacement);
  assert.equal((await acquisitions()).length, 3);
});

test('a cache hit still verifies the primary account and the replacement has its own cache', async t => {
  const {account, session, setProfile, acquisitions} = await connected(t);
  const original = await session.getToken(tenant, 'arm', signal());
  await setProfile({name: 'secondary@example.invalid'});
  await assert.rejects(session.getToken(tenant, 'arm', signal()), errorCode('session-ended'));
  assert.equal(session.signal.aborted, true);
  assert.equal((await acquisitions()).length, 1);
  const replacement = account.service.current();
  assert.ok(replacement);
  assert.notEqual(replacement, session);
  const token = await replacement.getToken(tenant, 'arm', signal());
  assert.notEqual(token, original);
  replacement.invalidateToken(original);
  assert.equal(await replacement.getToken(tenant, 'arm', signal()), token);
  assert.equal((await acquisitions()).length, 2);
});

test('a token acquired during an account replacement is discarded', async t => {
  const {account, session, dir, setProfile, acquisitions} = await connected(t);
  const gate = join(dir, 'token-gate');
  await setProfile({token: {gate}});
  const result = assert.rejects(session.getToken(tenant, 'arm', signal()), errorCode('session-ended'));
  await waitForAcquisition(acquisitions);
  await setProfile({name: 'secondary@example.invalid'});
  await writeFile(gate, '');
  await result;
  assert.equal(session.signal.aborted, true);
  assert.ok(account.service.current());
  assert.notEqual(account.service.current(), session);
});

test('Disconnect rejects every pending and later credential request from the old session', async t => {
  const {account, session, dir, setProfile, acquisitions} = await connected(t);
  await setProfile({token: {gate: join(dir, 'unreleased-gate')}});
  const requests = [signal(), signal()].map(caller => assert.rejects(
    session.getToken(tenant, 'arm', caller), errorCode('session-ended'),
  ));
  await waitForAcquisition(acquisitions);
  await account.change({kind: 'disconnect'});
  await Promise.all(requests);
  assert.equal(account.service.current(), undefined);
  await assert.rejects(session.getToken(tenant, 'arm', signal()), errorCode('session-ended'));
});

test('a verification failure refuses cached credentials and returns a sanitized CLI error', async t => {
  const {account, session, setProfile, acquisitions} = await connected(t);
  const read = () => session.getToken(tenant, 'arm', signal());
  const original = await read();
  await setProfile({showError: 'private account show output'});
  await assert.rejects(read(), error => errorCode('cli-error')(error) && !error.stack.includes('private account show output'));
  assert.equal(account.service.current(), session);
  assert.equal((await acquisitions()).length, 1);
  await setProfile();
  assert.notEqual(await read(), original);
  assert.equal((await acquisitions()).length, 2);
});

test('Consumers receive distinct structural errors without raw credential output', async t => {
  const {account, session, setProfile, settings} = await connected(t);
  const before = settings();
  const secret = 'private-credential-output';
  for (const [failure, code] of [
    ["Please run 'az login' to setup account.", 'signed-out'],
    ['AADSTS50076: additional authentication needed', 'reauth-required'],
    ['AADSTS50020: tenant has no matching user', 'no-access-in-tenant'],
    ['CLI failed', 'cli-error'],
  ]) {
    await setProfile({token: {stderr: `${failure} ${secret}`}});
    await assert.rejects(session.getToken(tenant, 'cognitive-services', signal()), error => {
      assert.ok(errorCode(code)(error));
      assert.ok(!String(error.stack).includes(secret));
      assert.ok(!JSON.stringify(error).includes(secret));
      return true;
    });
  }
  for (const output of [{tenant: otherTenant}, {tokenType: 'Other'}, {accessToken: `${secret}\r\n`}, {expires_on: 0}]) {
    await setProfile({token: {output}});
    await assert.rejects(session.getToken(tenant, 'arm', signal()), errorCode('cli-error'));
  }
  await setProfile({token: {value: secret}});
  assert.equal((await session.getToken(tenant, 'cognitive-services', signal())).value, secret);
  assert.deepEqual(settings(), before);
  assert.ok(!JSON.stringify(await account.status()).includes(secret));
});
