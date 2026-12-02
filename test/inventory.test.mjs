import assert from 'node:assert/strict';
import {chmod, copyFile, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {createAccount} from '../lib/account.js';
import {isAzureAuthError} from '../lib/contract.js';

const tenant = 'AAAAAAAA-0000-0000-0000-000000000001';
const secondTenant = 'BBBBBBBB-0000-0000-0000-000000000002';
const first = 'CCCCCCCC-0000-0000-0000-000000000003';
const second = 'DDDDDDDD-0000-0000-0000-000000000004';
const subscription = (id, tenantId = tenant, fields = {}) => ({
  id, tenantId, name: 'Test subscription', state: 'Enabled', cloudName: 'AzureCloud',
  user: {name: 'PRIMARY@example.invalid', type: 'user'}, ...fields,
});

async function connected(t) {
  const dir = await mkdtemp(join(tmpdir(), 'azure-inventory-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const azPath = join(dir, 'az');
  await copyFile(new URL('fixtures/fake-az.mjs', import.meta.url), azPath);
  await chmod(azPath, 0o700);
  const config = join(dir, 'account.json');
  const log = join(dir, 'commands.jsonl');
  process.env.AZURE_AUTH_FAKE_ACCOUNT = config;
  process.env.AZURE_AUTH_FAKE_LOG = log;
  t.after(() => {
    delete process.env.AZURE_AUTH_FAKE_ACCOUNT;
    delete process.env.AZURE_AUTH_FAKE_LOG;
  });
  async function setProfile(subscriptions, extra) {
    await writeFile(`${config}.next`, JSON.stringify({name: 'primary@example.invalid', id: tenant, subscription: first, subscriptions, ...extra}));
    await rename(`${config}.next`, config);
  }
  await setProfile([subscription(first)]);
  let settings = {azPath, connection: 'enabled'};
  const account = createAccount({
    read: () => settings,
    writable: () => true,
    async save(patch) { settings = {...settings, ...patch}; },
    changed() {},
  });
  t.after(() => account.dispose());
  assert.equal((await account.status()).connected, true);
  const session = account.service.current();
  assert.ok(session);
  return {account, session, setProfile, dir, commands: async () =>
    (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args.slice(0, 2).join(' '))};
}

const group = (id, ...ids) => ({tenantId: id.toLowerCase(), subscriptions: ids.map(id => ({
  subscriptionId: id.toLowerCase(), subscriptionName: 'Test subscription',
}))});

test('a Consumer reads fresh enabled public-cloud subscriptions grouped by tenant', async t => {
  const {account, session, setProfile, commands} = await connected(t);
  const signal = new AbortController().signal;
  assert.deepEqual(await session.inventory(signal), [group(tenant, first)]);

  await setProfile([
    subscription(second),
    subscription(first, secondTenant),
    subscription(first),
    subscription('EEEEEEEE-0000-0000-0000-000000000005', tenant, {state: 'Disabled'}),
    subscription('FFFFFFFF-0000-0000-0000-000000000006', tenant, {cloudName: 'AzureUSGovernment'}),
    subscription('not-a-guid'),
    subscription(second, 'not-a-guid'),
    subscription('EEEEEEEE-0000-0000-0000-000000000005', tenant, {user: {name: 'another@example.invalid', type: 'user'}}),
    subscription(tenant, tenant, {name: 'N/A(tenant level account)'}),
  ], {subscription: second, homeTenantId: secondTenant});
  assert.deepEqual(await session.inventory(signal), [group(tenant, second, first), group(secondTenant, first)]);
  assert.equal(account.service.current(), session);
  assert.deepEqual((await commands()).filter(command => command.startsWith('account ')), [
    'account show', 'account show', 'account list', 'account show', 'account show', 'account list', 'account show',
  ]);
});

async function waitForList(commands) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await commands()).includes('account list')) return;
    await delay(20);
  }
  assert.fail('CLI did not begin reading subscriptions');
}

const sessionEnded = error => isAzureAuthError(error) && error.code === 'session-ended';

test('a Consumer cannot list subscriptions after its account changes', async t => {
  const {account, session, setProfile, commands} = await connected(t);
  await setProfile([], {name: 'secondary@example.invalid'});
  await assert.rejects(session.inventory(new AbortController().signal), sessionEnded);
  assert.equal(session.signal.aborted, true);
  assert.ok(account.service.current());
  assert.notEqual(account.service.current(), session);
  assert.ok(!(await commands()).includes('account list'));
});

test('a Consumer discards inventory when the account switches during the read', async t => {
  const {account, session, setProfile, dir, commands} = await connected(t);
  const gate = join(dir, 'list-gate');
  await setProfile([subscription(first)], {listGate: gate});
  const read = assert.rejects(session.inventory(new AbortController().signal), sessionEnded);
  await waitForList(commands);
  await setProfile([], {name: 'secondary@example.invalid'});
  await writeFile(gate, '');
  await read;
  assert.equal(session.signal.aborted, true);
  assert.notEqual(account.service.current()?.id, session.id);
});

test('an older account check cannot undo a switch detected by an inventory read', async t => {
  const {account, session, setProfile, dir, commands} = await connected(t);
  const gate = join(dir, 'show-gate');
  await setProfile([subscription(first)], {slow: {gate, marker: join(dir, 'show-complete')}});
  const before = (await commands()).length;
  const olderStatus = account.status();
  const deadline = Date.now() + 5000;
  while (!(await commands()).slice(before).includes('account show')) {
    assert.ok(Date.now() < deadline, 'older account check did not start');
    await delay(20);
  }
  await setProfile([], {name: 'secondary@example.invalid'});
  await assert.rejects(session.inventory(new AbortController().signal), sessionEnded);
  const replacement = account.service.current();
  assert.ok(replacement);
  await writeFile(gate, '');
  assert.equal((await olderStatus).connected, true);
  assert.equal(account.service.current(), replacement);
});

test('an older account check retries after a newer verification confirms the existing session', async t => {
  const {account, session, setProfile, dir, commands} = await connected(t);
  const gate = join(dir, 'show-gate');
  await setProfile([], {name: 'secondary@example.invalid', slow: {gate, marker: join(dir, 'show-complete')}});
  const before = (await commands()).length;
  const olderStatus = account.status();
  const deadline = Date.now() + 5000;
  while (!(await commands()).slice(before).includes('account show')) {
    assert.ok(Date.now() < deadline, 'older account check did not start');
    await delay(20);
  }
  await setProfile([subscription(first)]);
  assert.deepEqual(await session.inventory(new AbortController().signal), [group(tenant, first)]);
  await writeFile(gate, '');
  assert.equal((await olderStatus).connected, true);
  assert.equal(account.service.current(), session);
});

test('Disconnect aborts in-flight Consumer inventory even while the CLI is still signed in', async t => {
  const {account, session, setProfile, dir, commands} = await connected(t);
  await setProfile([subscription(first)], {listGate: join(dir, 'unreleased-gate')});
  const read = assert.rejects(session.inventory(new AbortController().signal), sessionEnded);
  await waitForList(commands);
  await account.change({kind: 'disconnect'});
  await read;
  assert.equal(account.service.current(), undefined);
  await assert.rejects(session.inventory(new AbortController().signal), sessionEnded);
});

test('cancelling an inventory read leaves the current session usable', async t => {
  const {account, session, setProfile, dir, commands} = await connected(t);
  await setProfile([subscription(first)], {listGate: join(dir, 'unreleased-gate')});
  const caller = new AbortController();
  const reason = new Error('Consumer no longer needs inventory');
  const read = assert.rejects(session.inventory(caller.signal), error => error === reason);
  await waitForList(commands);
  caller.abort(reason);
  await read;
  await setProfile([subscription(first)]);
  assert.equal(account.service.current(), session);
  assert.deepEqual(await session.inventory(new AbortController().signal), [group(tenant, first)]);
});
