import assert from 'node:assert/strict';
import {execSync} from 'node:child_process';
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

async function connected(t, {recovered} = {}) {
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
    recovered,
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
  const commandLog = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const commands = async () => (await commandLog()).map(entry => entry.args);
  const acquisitions = async () => (await commands()).filter(args => args[1] === 'get-access-token');
  return {account, session, setProfile, dir, commands, commandLog, acquisitions, settings: () => settings};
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

test('reauth-required marks a tenant for either Resource until a token succeeds', async t => {
  const {account, session, setProfile} = await connected(t);
  for (const resource of ['arm', 'cognitive-services']) {
    await setProfile({token: {stderr: 'AADSTS50076: additional authentication needed'}});
    await assert.rejects(session.getToken(tenant, resource, signal()), errorCode('reauth-required'));
    assert.deepEqual((await account.refresh(signal())).tenantRecovery, [{tenantId: tenant}]);
    await setProfile();
    await session.getToken(tenant, resource, signal());
    assert.deepEqual((await account.status()).tenantRecovery, []);
  }
});

const reauth = {stderr: 'AADSTS50076: additional authentication needed'};
const recoveredAccount = {
  name: 'PRIMARY@example.invalid', id: tenant, subscription: tenant, token: {value: 'isolated-bearer'},
};

async function waitForRecovery(account, predicate) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const status = await account.status();
    if (await predicate(status)) return status;
    assert.ok(Date.now() < deadline, 'tenant recovery did not reach the expected state');
    await delay(20);
  }
}

test('tenant recovery installs a replacement before notifying both Consumers', async t => {
  let notify;
  const notification = new Promise(resolve => { notify = resolve; });
  const {account, session, setProfile, commandLog} = await connected(t, {
    recovered: (id, recoveredTenant) => notify({id, recoveredTenant, retries: [
      session.getToken(tenant, 'arm', signal()),
      session.getToken(tenant, 'cognitive-services', signal()),
    ]}),
  });
  await setProfile({token: reauth, login: {result: recoveredAccount}});
  await assert.rejects(account.recoverTenant(session.id, tenant, 'browser'), {name: 'TenantRecoveryUnavailable'});
  await assert.rejects(session.getToken(tenant, 'arm', signal()), errorCode('reauth-required'));
  await assert.rejects(account.recoverTenant(session.id, '--help', 'browser'), {name: 'TenantRecoveryUnavailable'});
  await assert.rejects(account.recoverTenant('wrong-session', tenant, 'browser'), {name: 'TenantRecoveryUnavailable'});
  await assert.rejects(account.recoverTenant(session.id, tenant, 'terminal'), {name: 'TenantRecoveryUnavailable'});
  const started = await account.recoverTenant(session.id, tenant.toUpperCase(), 'browser');
  assert.deepEqual(started.tenantRecovery, [{tenantId: tenant, running: true}]);
  const {id, recoveredTenant, retries} = await Promise.race([
    notification, delay(5000, undefined, {ref: false}).then(() => assert.fail('missing tenant-recovered')),
  ]);
  assert.equal(id, session.id);
  assert.equal(recoveredTenant, tenant);
  assert.deepEqual((await Promise.all(retries)).map(token => token.value), ['isolated-bearer', 'isolated-bearer']);
  assert.deepEqual((await account.status()).tenantRecovery, []);
  assert.equal(account.service.current(), session);
  const commands = await commandLog();
  const login = commands.find(entry => entry.args[0] === 'login');
  assert.notEqual(login.configDir, commands[0].configDir);
  assert.deepEqual(login.args.slice(0, 3), ['login', '--tenant', tenant]);
  assert.equal(await session.getToken(otherTenant, 'arm', signal()).catch(error => error.code), 'reauth-required');
});

test('terminal recovery verifies only the issued isolated profile and retires the command', async t => {
  const events = [];
  const {account, session, setProfile, commandLog} = await connected(t, {recovered: (...args) => events.push(args)});
  await setProfile({token: reauth, login: {noBrowser: true, result: recoveredAccount}});
  await assert.rejects(session.getToken(tenant, 'cognitive-services', signal()), errorCode('reauth-required'));
  await account.recoverTenant(session.id, tenant, 'browser');
  const fallback = await waitForRecovery(account, status => Boolean(status.tenantRecovery[0]?.terminalCommand));
  const {terminalCommand} = fallback.tenantRecovery[0];
  assert.equal(fallback.tenantRecovery[0].problem, 'browser-unavailable');
  await account.recoverTenant(session.id, tenant, 'terminal');
  await waitForRecovery(account, status => status.tenantRecovery[0]?.problem === 'terminal-unverified');
  assert.deepEqual(events, []);
  execSync(terminalCommand, {stdio: 'pipe'});
  await account.recoverTenant(session.id, tenant, 'terminal');
  const recovered = await waitForRecovery(account, status => !status.tenantRecovery[0]?.running);
  assert.deepEqual(events, [[session.id, tenant]]);
  assert.deepEqual(recovered.tenantRecovery, []);
  await assert.rejects(account.recoverTenant(session.id, tenant, 'browser'), {name: 'TenantRecoveryUnavailable'});
  assert.throws(() => execSync(terminalCommand, {stdio: 'pipe'}));
  assert.equal((await session.getToken(tenant, 'cognitive-services', signal())).value, 'isolated-bearer');
  const login = (await commandLog()).filter(entry => entry.args[0] === 'login');
  assert.equal(login.length, 2);
  assert.equal(login[0].configDir, login[1].configDir);
});

test('Disconnect during recovery drops the mark and suppresses late completion', async t => {
  const events = [];
  const {account, session, setProfile, dir, commandLog} = await connected(t, {recovered: (...args) => events.push(args)});
  const gate = join(dir, 'login-gate');
  await setProfile({token: reauth, login: {gate, result: recoveredAccount}});
  await assert.rejects(session.getToken(tenant, 'arm', signal()), errorCode('reauth-required'));
  await account.recoverTenant(session.id, tenant, 'browser');
  await waitForRecovery(account, async () => (await commandLog()).some(entry => entry.args[0] === 'login'));
  await assert.rejects(account.recoverTenant(session.id, tenant, 'browser'), {name: 'TenantRecoveryUnavailable'});
  await account.change({kind: 'disconnect'});
  await writeFile(gate, 'release');
  assert.equal(account.service.current(), undefined);
  assert.equal(session.signal.aborted, true);
  const next = await account.change({kind: 'connect'});
  assert.notEqual(next.connectionId, session.id);
  assert.deepEqual(next.tenantRecovery, []);
  assert.deepEqual(events, []);
});

test('tenant recovery with another principal disconnects without acquiring its tokens', async t => {
  const events = [];
  const {account, session, setProfile, settings, acquisitions} = await connected(t, {recovered: (...args) => events.push(args)});
  await setProfile({token: reauth, login: {result: {...recoveredAccount, name: 'different@example.invalid'}}});
  await assert.rejects(session.getToken(tenant, 'arm', signal()), errorCode('reauth-required'));
  await account.recoverTenant(session.id, tenant, 'browser');
  const status = await waitForRecovery(account, next => next.loginProblem === 'identity-changed');
  assert.equal(status.connected, false);
  assert.equal(settings().connection, 'disconnected');
  assert.equal(session.signal.reason.code, 'signed-out');
  assert.equal((await acquisitions()).length, 1);
  assert.deepEqual(events, []);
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
