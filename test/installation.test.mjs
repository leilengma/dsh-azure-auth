import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const dsh = process.env.DSH_BIN ?? 'dsh'
const chromiumBin = process.env.CHROMIUM_BIN
const provider = { name: 'dsh-azure-auth', id: 'azure-auth', label: 'Azure Account' }
const consumerA = { name: 'dsh-azure-auth-spike-a', id: 'consumer-a', label: 'Consumer A' }
const consumerB = { name: 'dsh-azure-auth-spike-b', id: 'consumer-b', label: 'Consumer B' }
const savedLabel = 'saved-spike-setting'
const workspacePatch = '- id: workspace-controller\n  config:\n    documentsDirectory: '
const fixture = file => new URL(`fixtures/${file}`, import.meta.url)
const projectDir = fileURLToPath(new URL('../', import.meta.url))

const inheritedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:DSH_|AZURE_|DEEPSEEK_|npm_config_|NODE_OPTIONS$)/i.test(key)))
const env = {
  ...inheritedEnv,
  DSH_TELEMETRY_DISABLED: '1',
  DEEPSEEK_API_KEY: 'spike-placeholder-not-a-credential',
  npm_config_registry: 'https://registry.npmjs.org',
}

function run(command, args, options) {
  return execFileSync(command, args, { env, encoding: 'utf8', timeout: 60_000, ...options }).trim()
}

async function pack(root, plugin, { providerPack, insertProvider = false, releaseConsumer = false } = {}) {
  const dir = join(root, `${plugin.id}-${insertProvider ? 'auto' : 'direct'}`)
  await mkdir(dir)
  const isProvider = plugin === provider
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: plugin.name,
    version: '0.0.0',
    type: 'module',
    exports: { '.': './host.mjs', './client': './client.js', './package.json': './package.json' },
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-renderer'] },
    },
    files: ['host.mjs', 'client.js', 'cordis.patch.yml'],
    dependencies: isProvider ? { '@deepseek-ai/schemastery': '3.19.0' } : { [provider.name]: `file:${providerPack}` },
    ...(releaseConsumer && { devDependencies: { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/cordis-plugin-loader': '1.1.0',
      '@deepseek-ai/dsh-client-connection': '0.2.2-rc.5', '@deepseek-ai/dsh-typert-protocol': '0.2.2-rc.5',
      '@types/node': '22.19.1' } }),
  }))
  const entries = insertProvider ? [provider, plugin] : [plugin]
  await writeFile(join(dir, 'cordis.patch.yml'), '- insert:\n' + entries.map(({ id, name }) =>
    `    - id: ${id}\n      name: ${name}\n`).join(''))
  if (releaseConsumer) {
    await copyFile(fixture('release-consumer.mts'), join(dir, 'host.mts'))
    await copyFile(fixture('release-contract.mjs'), join(dir, 'release-contract.mjs'))
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir })
    run(process.execPath, ['release-contract.mjs'], { cwd: dir })
    execFileSync(process.execPath, [join(projectDir, 'node_modules/typescript/bin/tsc'),
      '--strict', '--module', 'nodenext', '--target', 'es2022', 'host.mts'], { cwd: dir, env, timeout: 60_000, stdio: 'inherit' })
  } else {
    await copyFile(fixture(isProvider ? 'provider.mjs' : 'consumer.mjs'), join(dir, 'host.mjs'))
  }
  const client = (await readFile(fixture('client.js'), 'utf8'))
    .replace('__PACKAGE__', plugin.name).replace('__ENTRY__', plugin.id).replace('__PANEL__', plugin.label)
  await writeFile(join(dir, 'client.js'), client)
  const filename = run('npm', ['pack', '--ignore-scripts', '--silent'], { cwd: dir })
  return join(dir, filename)
}

async function waitFor(description, check) {
  const deadline = Date.now() + 10_000
  do {
    const result = await check()
    if (result) return result
    await delay(50)
  } while (Date.now() < deadline)
  assert.fail(description)
}

async function profile(t, root, browser, name, extraEnv = {}) {
  const home = join(root, name)
  const workspace = join(home, 'workspace')
  const profileDir = join(home, 'profiles', 'web')
  const patch = join(profileDir, 'cordis.patch.yml')
  const log = join(home, 'events.jsonl')
  const bootEnv = { ...env, ...extraEnv, DSH_HOME: home, AZURE_AUTH_SPIKE_LOG: log }
  await mkdir(workspace, { recursive: true })
  await writeFile(log, '')
  let server, context, output

  async function stop() {
    const child = server
    try {
      await context?.close()
    } finally {
      context = undefined
      server = undefined
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'exit')
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
        child.kill()
        try { await closed } finally { clearTimeout(timer) }
      }
    }
  }
  t.after(stop)
  const command = (...args) => run(dsh, args, { env: bootEnv })
  const profileCommand = (verb, arg) => command('plugin', '--profile', 'web', verb, arg, '-w')

  async function start(seed) {
    await writeFile(log, '')
    server = spawn(dsh, ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      env: { ...bootEnv, AZURE_AUTH_SPIKE_SEED: seed ?? '' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    output = ''
    let spawnError
    server.once('error', error => { spawnError = error })
    const onData = chunk => { output += chunk }
    server.stdout.setEncoding('utf8').on('data', onData)
    server.stderr.setEncoding('utf8').on('data', onData)
    let url
    url = await waitFor('Harness web did not start', () => {
      if (spawnError) throw spawnError
      assert.equal(server.exitCode ?? server.signalCode, null, output.replace(/token=\S+/g, 'token=[redacted]'))
      const address = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)\r?$/m.exec(output)?.[1]
      return address && new URL(address)
    })
    output = '' // Do not retain the Harness bootstrap URL after authentication setup.
    context = await browser.newContext()
    await context.route('**/*', route => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    try { await page.goto(url.href) } catch { throw new Error('Could not open the isolated Harness web profile') }
    const preview = page.getByRole('dialog', { name: 'Preview Notice' }).getByRole('button', { name: 'Continue', exact: true })
    await page.addLocatorHandler(preview, button => button.click())
    return page
  }

  return {
    home,
    install: pack => profileCommand('add', pack),
    remove: plugin => profileCommand('remove', plugin.name),
    async prepare() {
      await writeFile(patch, `${workspacePatch}${JSON.stringify(workspace)}\n`)
    },
    async entries() {
      const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
      const direct = Object.keys(manifest.dependencies).filter(name => [provider, consumerA, consumerB].some(p => p.name === name))
      const entries = command('web', '--dump-config').split('\n').filter(line => /^- id: (azure-auth|consumer-[ab])$/.test(line))
      t.diagnostic(`direct: ${direct.join(', ')}; composed: ${entries.map(line => line.slice(6)).join(', ')}`)
      return { direct, entries }
    },
    async journal() {
      return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    },
    async setProviderEnabled(enabled) {
      const previous = await readFile(patch, 'utf8')
      const next = enabled ? previous.replace(/- id: azure-auth\n  disabled: true\n$/, '') : `${previous}- id: azure-auth\n  disabled: true\n`
      await writeFile(`${patch}.next`, next)
      await rename(`${patch}.next`, patch)
    },
    patch: () => readFile(patch, 'utf8'),
    outputContains: text => output.includes(text),
    start,
    stop,
  }
}

const nav = (page, plugin) => page.getByRole('button', { name: plugin.label, exact: true })
const heading = (page, plugin) => page.getByRole('heading', { name: plugin.label, exact: true })

async function open(page, plugin) {
  await nav(page, plugin).click()
  await heading(page, plugin).waitFor()
  assert.equal(await nav(page, plugin).count(), 1)
}

async function verifyPanelsAndService(profile, page, consumers, label, previousInstance) {
  for (const consumer of consumers) {
    await open(page, consumer)
    await page.getByRole('button', { name: 'Open Azure Account', exact: true }).click()
    await heading(page, provider).waitFor()
  }
  await open(page, provider)
  return waitFor('Expected one live provider and work from each Consumer through it', async () => {
    const rows = await profile.journal()
    const stopped = new Set(rows.filter(row => row.event === 'provider-stop').map(row => row.instance))
    const live = rows.filter(row => row.event === 'provider-start' && !stopped.has(row.instance))
    assert.ok(live.length <= 1, 'multiple providers running at once')
    const instance = live[0]?.instance
    if (!instance || instance === previousInstance) return
    if (consumers.every(consumer => rows.some(row =>
      row.event === 'work' && row.instance === instance && row.consumer === consumer.id && row.label === label))) return instance
  })
}

test('packed release candidate connects one Azure account for two v1 Consumers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'azure-auth-release-'))
  let browser
  t.after(async () => {
    try { await browser?.close() } finally { await rm(root, { force: true, recursive: true }) }
  })
  const providerFilename = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', root], { cwd: projectDir }))[0].filename
  const providerPack = join(root, providerFilename)
  browser = await chromium.launch(chromiumBin ? { executablePath: chromiumBin } : { channel: 'chrome' })
  const fallback = join(root, 'az')
  const cli = join(root, 'trusted-az')
  const fakeAccount = join(root, 'account.json')
  const cliLog = join(root, 'cli.jsonl')
  const configDir = join(root, "Harness host's Azure profile")
  for (const executable of [fallback, cli]) {
    await copyFile(fixture('fake-az.mjs'), executable)
    // Extensionless fixtures run as ESM because their imports are detected by Node 22.
    await chmod(executable, 0o700)
  }
  await writeFile(cliLog, '')
  const account = (name, subscription = 'private-subscription', slow) =>
    writeFile(fakeAccount, JSON.stringify({name, subscription, slow, id: 'private-tenant'}))
  await account('private-primary@example.invalid')
  const commands = async () => (await readFile(cliLog, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const p = await profile(t, root, browser, 'release', {
    PATH: `${root}:${env.PATH}`, AZURE_AUTH_FAKE_LOG: cliLog, AZURE_AUTH_FAKE_ACCOUNT: fakeAccount,
    AZURE_AUTH_FAILING_CONSUMER: consumerA.id, AZURE_CONFIG_DIR: configDir,
  })
  const button = (page, name) => page.getByRole('button', {name, exact: true})
  const panelState = (page, connected) => page.getByText(`Azure account ${connected ? 'connected' : 'not connected'}.`, {exact: true}).waitFor()
  const api = (page, action, body) => page.evaluate(async ({action, body}) => {
    const response = await fetch(`/api/azure-auth/${action}`, {
      method: ['status', 'refresh'].includes(action) ? 'GET' : 'POST',
      ...(body && {headers: {'content-type': 'application/json'}, body: JSON.stringify(body)}),
    })
    return {status: response.status, text: await response.text()}
  }, {action, body})
  async function sharedSession(previous) {
    return waitFor('both Consumers must see the same new session', async () => {
      const rows = await p.journal()
      const ids = [consumerA, consumerB].map(({id}) => rows.filter(row => row.consumer === id
        && ['connection-changed', 'release-consumer'].includes(row.event)).at(-1)?.sessionId)
      return ids[0] && ids[0] === ids[1] && ids[0] !== previous && ids[0]
    })
  }
  async function ended(sessionId, nextId) {
    await waitFor('both Consumers must abort the ended session', async () => {
      const rows = await p.journal()
      return [consumerA, consumerB].every(({id}) => {
        const end = rows.findIndex(row => row.event === 'session-ended'
          && row.consumer === id && row.sessionId === sessionId && row.currentId === nextId)
        return end >= 0 && rows.slice(end + 1).some(row => row.event === 'connection-changed'
          && row.consumer === id && row.sessionId === nextId && row.currentMatches)
      })
    })
  }
  try {
    p.install(providerPack)
    await p.prepare()
    assert.deepEqual((await p.entries()).entries, ['- id: azure-auth'])
    const page = await p.start()
    await open(page, provider)
    await panelState(page, false)
    await button(page, 'Connect').waitFor()
    await page.getByText(/Selected CLI:/).waitFor()
    await page.getByText('Disconnect ends the connection for every Consumer. It does not sign you out of Azure CLI or change your default subscription.').waitFor()
    const unavailableStatus = '**/api/azure-auth/refresh'
    await page.route(unavailableStatus, route => route.fulfill({status: 503, json: {error: 'settings-unavailable'}}))
    await button(page, 'Refresh').click()
    await page.getByRole('alert').filter({hasText: /check that the Harness profile is writable/i}).waitFor()
    assert.equal(await button(page, 'Connect').isDisabled(), true)
    await page.unroute(unavailableStatus)
    await button(page, 'Refresh').click()
    await page.getByText(/Selected CLI:/).waitFor()
    await account(undefined)
    await button(page, 'Refresh').click()
    await page.getByText(/Azure CLI is signed out/).waitFor()
    await account('private-primary@example.invalid')
    await panelState(page, false)
    const beforeInvalid = (await commands()).length
    const unauthorized = await fetch(new URL('/api/azure-auth/connect', page.url()), {method: 'POST'})
    assert.equal(unauthorized.status, 401)
    const pathInput = page.getByLabel('Azure CLI executable path')
    await pathInput.fill(join(p.home, 'missing-az'))
    await page.getByRole('button', { name: 'Save path' }).click()
    await page.getByText(/configured Azure CLI path is not executable/).waitFor()
    assert.equal(await button(page, 'Connect').isDisabled(), true)
    assert.equal((await commands()).length, beforeInvalid, 'invalid explicit path never falls back')
    await p.stop()

    for (const consumer of [consumerA, consumerB]) {
      p.install(await pack(root, consumer, { providerPack, releaseConsumer: true }))
    }
    assert.deepEqual((await p.entries()).entries.sort(), ['- id: azure-auth', '- id: consumer-a', '- id: consumer-b'])
    let connectedPage = await p.start()
    await open(connectedPage, consumerA)
    await button(connectedPage, 'Open Azure Account').click()
    await heading(connectedPage, provider).waitFor()
    await panelState(connectedPage, false)
    const reports = await waitFor('Consumers did not detect the provider', async () => {
      const rows = (await p.journal()).filter(row => row.event === 'release-consumer')
      return rows.length === 2 && rows
    })
    assert.deepEqual(reports.sort((a, b) => a.consumer.localeCompare(b.consumer)), [consumerA, consumerB].map(({id}) =>
      ({event: 'release-consumer', consumer: id, version: 1, state: 'disconnected'})))
    await connectedPage.getByLabel('Azure CLI executable path').fill(cli)
    await button(connectedPage, 'Save path').click()
    await button(connectedPage, 'Connect').click()
    await panelState(connectedPage, true)
    const primary = await sharedSession()
    assert.match(primary, /^[0-9a-f-]{36}$/)
    const status = await api(connectedPage, 'status')
    assert.equal(status.status, 200)
    assert.doesNotMatch(status.text, /private-|sessionId|identity/)
    assert.match(await p.patch(), /connection: enabled/)
    assert.match(await p.patch(), /azPath: .*trusted-az/)

    await account('private-primary@example.invalid', 'different-default')
    await api(connectedPage, 'status')
    assert.equal(await sharedSession(), primary, 'a default subscription change is not an account switch')

    await account('private-secondary@example.invalid')
    const secondary = await sharedSession(primary) // No browser recheck is needed for an external account switch.
    await ended(primary, secondary)
    await account(undefined)
    await ended(secondary)
    await button(connectedPage, 'Refresh').click()
    await connectedPage.getByText(/Azure CLI is signed out/).waitFor()
    await account('private-primary@example.invalid')
    await button(connectedPage, 'Connect').click()
    await panelState(connectedPage, true)
    const reconnected = await sharedSession(secondary)

    await connectedPage.getByLabel('Azure CLI executable path').fill(fallback)
    await button(connectedPage, 'Save path').click()
    await panelState(connectedPage, false)
    await ended(reconnected)
    await button(connectedPage, 'Connect').click()
    await panelState(connectedPage, true)
    const beforeUnload = await sharedSession(reconnected)
    await p.setProviderEnabled(false)
    await ended(beforeUnload)
    await nav(connectedPage, provider).waitFor({state: 'hidden'})
    await p.setProviderEnabled(true)
    await open(connectedPage, provider)
    await panelState(connectedPage, true)
    const reloaded = await sharedSession(beforeUnload)

    // Restart must not publish the saved intent before verifying the saved executable.
    await p.stop()
    await rename(fallback, `${fallback}.hidden`)
    connectedPage = await p.start()
    await open(connectedPage, provider)
    await connectedPage.getByText(/configured Azure CLI path is not executable/).waitFor()
    assert.ok(!(await p.journal()).some(row => row.sessionId), 'no session for an unavailable persisted executable')
    await rename(`${fallback}.hidden`, fallback)
    await button(connectedPage, 'Refresh').click()
    await panelState(connectedPage, true)
    const restarted = await sharedSession(reloaded)

    // Disconnect while a status verification is waiting on the old CLI account.
    const gate = join(root, 'finish-slow-cli')
    const marker = join(root, 'slow-cli-child-finished')
    await account('late-result@example.invalid', 'private-subscription', {gate, marker})
    const previousCommands = (await commands()).length
    const outstanding = api(connectedPage, 'status')
    const slow = await waitFor('old CLI verification did not start', async () =>
      (await commands()).slice(previousCommands).find(row => row.args[0] === 'account'))
    const beforeConnect = (await commands()).length
    const pendingConnect = api(connectedPage, 'connect')
    await waitFor('concurrent Connect did not start verifying the account', async () =>
      (await commands()).slice(beforeConnect).some(row => row.args[0] === 'account'))
    await account('private-primary@example.invalid')
    await button(connectedPage, 'Disconnect').click()
    await panelState(connectedPage, false)
    await ended(restarted)
    assert.equal(JSON.parse((await outstanding).text).connected, false)
    assert.deepEqual(await pendingConnect, {status: 409, text: '{"error":"change-superseded"}'})
    await waitFor('old CLI work was not terminated', () => {
      try { process.kill(slow.pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
    })
    await writeFile(gate, '')
    await delay(300)
    await assert.rejects(readFile(marker), {code: 'ENOENT'}, 'the old CLI launcher child was also stopped')
    const events = (await p.journal()).filter(row => row.event === 'connection-changed')
    assert.ok(events.every(row => row.currentMatches), 'events reflect current()')
    assert.ok(events.filter(row => row.sessionId).every(row =>
      JSON.stringify(row.fields) === JSON.stringify(['getToken', 'id', 'invalidateToken', 'inventory', 'signal'])))
    for (const {id} of [consumerA, consumerB]) {
      assert.deepEqual(events.filter(row => row.consumer === id && row.sessionId).map(row => row.sessionId), [restarted],
        'the slow account result cannot revive the connection')
    }
    assert.match(await p.patch(), /connection: disconnected/)
    assert.ok((await commands()).every(row => row.args[0] === '--version' || ['account show', 'account list'].includes(row.args.slice(0, 2).join(' '))))
    await p.stop()
    connectedPage = await p.start()
    await open(connectedPage, provider)
    await panelState(connectedPage, false)
    assert.ok(!(await p.journal()).some(row => row.sessionId), 'Disconnect persists across restart')

    await t.test('sign in from the authenticated panel, then publish only after verification', async () => {
      const page = connectedPage
      const loginGate = join(root, 'finish-login')
      const verificationGate = join(root, 'verify-login')
      await writeFile(fakeAccount, JSON.stringify({login: {gate: loginGate, result: {
        name: 'private-interactive@example.invalid', subscription: 'private-subscription', id: 'private-tenant',
        slow: {gate: verificationGate, marker: join(root, 'verified-login')},
      }}}))
      await button(page, 'Refresh').click()
      await page.getByText(/Azure CLI is signed out/).waitFor()
      assert.equal((await fetch(new URL('/api/azure-auth/login', page.url()), {method: 'POST'})).status, 401)
      await button(page, 'Sign in').click()
      await waitFor('browser sign-in did not start', async () => (await commands()).some(row => row.args[0] === 'login'))
      await button(page, 'Cancel sign-in').waitFor()
      await writeFile(loginGate, '')
      await waitFor('sign-in did not verify the resulting account', async () => {
        const rows = await commands()
        return rows.slice(rows.findIndex(row => row.args[0] === 'login') + 1).some(row => row.args[1] === 'show')
      })
      assert.equal(JSON.parse((await api(page, 'status')).text).connected, false)
      assert.ok(!(await p.journal()).some(row => row.sessionId), 'CLI login alone must not publish a session')
      await writeFile(verificationGate, '')
      await panelState(page, true)
      const signedIn = await sharedSession()
      assert.match(await p.patch(), /connection: enabled/)
      await account(undefined)
      await button(page, 'Refresh').click()
      await panelState(page, false)
      await ended(signedIn)
    })

    await t.test('Cancel sign-in stops the host process without publishing a session', async () => {
      const page = connectedPage
      const gate = join(root, 'finish-cancelled-login')
      await writeFile(fakeAccount, JSON.stringify({login: {gate, result: {
        name: 'private-cancelled@example.invalid', subscription: 'private-subscription', id: 'private-tenant',
      }}}))
      const before = (await commands()).length
      const beforeEvents = (await p.journal()).length
      await button(page, 'Sign in').click()
      const login = await waitFor('cancellable CLI login did not start', async () =>
        (await commands()).slice(before).find(row => row.args[0] === 'login'))
      await button(page, 'Cancel sign-in').click()
      await page.getByText('Sign-in cancelled.', {exact: true}).waitFor()
      await panelState(page, false)
      await waitFor('cancelled login was not terminated', () => {
        try { process.kill(login.pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
      })
      await writeFile(gate, '')
      assert.equal(JSON.parse((await api(page, 'status')).text).cli, 'signed-out')
      assert.ok(!(await p.journal()).slice(beforeEvents).some(row => row.sessionId), 'cancelled login cannot publish a session')
    })

    await t.test('terminal fallback uses the same profile and both paths refuse a nonempty profile', async () => {
      const page = connectedPage
      const gate = join(root, 'finish-device-login')
      const login = {noBrowser: true, gate, result: {
        name: 'private-terminal@example.invalid', subscription: 'private-subscription', id: 'private-tenant',
      }}
      const setProfile = subscriptions => writeFile(fakeAccount, JSON.stringify({subscriptions, login}))
      const loginCommands = async () => (await commands()).filter(row => row.args[0] === 'login')
      const before = (await loginCommands()).length
      const beforeEvents = (await p.journal()).length
      const existing = [{id: 'private-existing-default', isDefault: true}]
      await setProfile(existing)
      await button(page, 'Sign in').click()
      await page.getByText(/Sign-in was blocked to protect your default subscription/).waitFor()
      assert.equal((await loginCommands()).length, before, 'interactive sign-in must not invoke az login')
      assert.deepEqual(JSON.parse(await readFile(fakeAccount, 'utf8')).subscriptions, existing)

      await setProfile([])
      await button(page, 'Sign in').click()
      await page.getByText(/could not open a browser on the Harness host/).waitFor()
      const status = await api(page, 'status')
      assert.doesNotMatch(status.text, /private-device-code/)
      const terminal = page.locator('pre code').filter({hasText: '--use-device-code'})
      const command = await terminal.textContent()
      const terminalEnv = {...env, AZURE_CONFIG_DIR: join(root, 'other-profile'),
        AZURE_AUTH_FAKE_LOG: cliLog, AZURE_AUTH_FAKE_ACCOUNT: fakeAccount}
      assert.ok(command)
      await setProfile(existing)
      assert.throws(() => run('/bin/sh', ['-c', command], {env: terminalEnv, stdio: 'pipe'}), /Cannot confirm an empty Azure CLI profile/)
      assert.equal((await loginCommands()).length, before + 1, 'terminal sign-in must recheck the profile before az login')
      assert.deepEqual(JSON.parse(await readFile(fakeAccount, 'utf8')).subscriptions, existing)
      await setProfile([])
      await button(page, 'Verify terminal sign-in').click()
      await page.getByText(/Could not verify sign-in in the selected Azure CLI profile/).waitFor()
      await panelState(page, false)
      assert.ok(!(await p.journal()).slice(beforeEvents).some(row => row.sessionId))

      await writeFile(gate, '')
      run('/bin/sh', ['-c', command], {env: terminalEnv})
      assert.equal(JSON.parse((await api(page, 'status')).text).connected, false, 'terminal login is not explicit verification')
      assert.ok(!(await p.journal()).slice(beforeEvents).some(row => row.sessionId))
      await button(page, 'Verify terminal sign-in').click()
      await panelState(page, true)
      const signedIn = await sharedSession()
      assert.match(await p.patch(), /connection: enabled/)
      const loginAttempts = (await loginCommands()).slice(before)
      assert.deepEqual(loginAttempts.map(({path, configDir, args}) => ({path, configDir, args})), [
        {path: fallback, configDir, args: ['login', '--output', 'none']},
        {path: fallback, configDir, args: ['login', '--use-device-code', '--output', 'none']},
      ])
      await button(page, 'Disconnect').click()
      await panelState(page, false)
      await ended(signedIn)
    })

    await t.test('Refresh replaces the displayed inventory and discards a read across account changes', async () => {
      const page = connectedPage
      const tenantId = 'AAAAAAAA-0000-0000-0000-000000000001'
      const subscription = (id, name, extra) => ({
        id, tenantId, name, state: 'Enabled', cloudName: 'AzureCloud',
        user: {name: 'private-primary@example.invalid', type: 'user'}, ...extra,
      })
      const first = subscription('BBBBBBBB-0000-0000-0000-000000000002', 'First subscription')
      const latest = subscription('CCCCCCCC-0000-0000-0000-000000000003', 'Latest subscription')
      async function setInventory(subscriptions, extra) {
        await writeFile(`${fakeAccount}.next`, JSON.stringify({
          name: 'private-primary@example.invalid', id: tenantId, subscription: first.id, subscriptions, ...extra,
        }))
        await rename(`${fakeAccount}.next`, fakeAccount)
      }
      const readConsumer = () => page.evaluate(async id => {
        const response = await fetch(`/api/test-consumer-inventory/${id}`)
        if (!response.ok) throw new Error(`Consumer inventory returned ${response.status}`)
        return response.json()
      }, consumerB.id)
      assert.equal((await fetch(new URL('/api/azure-auth/refresh', page.url()))).status, 401)
      await setInventory([first])
      await button(page, 'Connect').click()
      await page.getByText('First subscription', {exact: true}).waitFor()
      const firstConsumerRead = await readConsumer()
      assert.equal(firstConsumerRead.inventory[0].subscriptions[0].subscriptionId, first.id.toLowerCase())
      const saved = await p.patch()
      const before = (await commands()).length
      await setInventory([latest,
        subscription(first.id, 'Disabled subscription', {state: 'Disabled'}),
        subscription(first.id, 'Other cloud', {cloudName: 'AzureChinaCloud'}),
      ])
      await button(page, 'Refresh').click()
      await page.getByText('Latest subscription', {exact: true}).waitFor()
      await page.getByText(tenantId.toLowerCase(), {exact: true}).waitFor()
      const latestConsumerRead = await readConsumer()
      assert.equal(latestConsumerRead.sessionId, firstConsumerRead.sessionId)
      assert.deepEqual(latestConsumerRead.inventory, [{tenantId: tenantId.toLowerCase(), subscriptions: [
        {subscriptionId: latest.id.toLowerCase(), subscriptionName: latest.name},
      ]}])
      for (const hidden of ['First subscription', 'Disabled subscription', 'Other cloud']) {
        assert.equal(await page.getByText(hidden, {exact: true}).count(), 0)
      }
      assert.equal(await p.patch(), saved)
      assert.equal(JSON.parse(await readFile(fakeAccount, 'utf8')).subscription, first.id)
      const readCommands = (await commands()).slice(before).filter(row => row.args[0] !== '--version')
        .map(row => row.args.slice(0, 2).join(' '))
      const list = readCommands.indexOf('account list')
      assert.ok(list > 0 && readCommands[list - 1] === 'account show' && readCommands[list + 1] === 'account show')
      assert.ok(readCommands.every(command => ['account show', 'account list'].includes(command)))
      assert.ok((await commands()).slice(before).filter(row => row.args[1] === 'list')
        .every(row => row.args.join(' ') === 'account list --all --output json --only-show-errors'))

      const gate = join(root, 'finish-panel-list')
      await setInventory([first], {listGate: gate})
      const beforeSwitch = (await commands()).length
      await button(page, 'Refresh').click()
      await waitFor('panel did not begin reading subscriptions', async () =>
        (await commands()).slice(beforeSwitch).some(row => row.args[1] === 'list'))
      await page.getByText('Latest subscription', {exact: true}).waitFor({state: 'hidden'})
      await setInventory([], {name: 'private-secondary@example.invalid'})
      await writeFile(gate, '')
      await page.getByRole('alert').filter({hasText: /Another Azure Account change/}).waitFor()
      assert.equal(await page.getByText('First subscription', {exact: true}).count(), 0)
      assert.equal(await page.getByText('Latest subscription', {exact: true}).count(), 0)

      await setInventory([latest])
      await button(page, 'Refresh').click()
      await page.getByText('Latest subscription', {exact: true}).waitFor()
      await setInventory([first], {listGate: join(root, 'never-release-panel-list')})
      const beforeDisconnect = (await commands()).length
      await button(page, 'Refresh').click()
      await waitFor('second panel read did not start', async () =>
        (await commands()).slice(beforeDisconnect).some(row => row.args[1] === 'list'))
      assert.equal(JSON.parse((await api(page, 'disconnect')).text).connected, false)
      await page.getByRole('alert').filter({hasText: /Another Azure Account change/}).waitFor()
      assert.equal(await page.getByText('First subscription', {exact: true}).count(), 0)
      assert.equal(await page.getByText('Latest subscription', {exact: true}).count(), 0)

      await setInventory([latest])
      await button(page, 'Refresh').click()
      await button(page, 'Connect').click()
      await page.getByText('Latest subscription', {exact: true}).waitFor()
      await setInventory([first])
      const refreshUrl = '**/api/azure-auth/refresh'
      const received = Promise.withResolvers()
      const release = Promise.withResolvers()
      await page.route(refreshUrl, async route => {
        try {
          const response = await route.fetch()
          assert.equal(response.status(), 200)
          received.resolve()
          await release.promise
          await route.fulfill({response})
        } catch (error) {
          received.reject(error)
          await route.abort().catch(() => {})
        }
      })
      try {
        await button(page, 'Refresh').click()
        await received.promise
        assert.equal(JSON.parse((await api(page, 'disconnect')).text).connected, false)
      } finally {
        release.resolve()
        await page.unrouteAll({behavior: 'wait'})
      }
      await page.getByRole('alert').filter({hasText: /Another Azure Account change/}).waitFor({timeout: 5000})
      assert.equal(await page.getByText('First subscription', {exact: true}).count(), 0)
    })

    await t.test('both Consumers share host credentials and retry after tenant recovery without exposing CLI output', async () => {
      const page = connectedPage
      const tenant = 'aaaaaaaa-0000-0000-0000-000000000001'
      const bearer = 'private-test-bearer'
      const rawError = 'private-test-cli-error'
      const setToken = async (token, login) => {
        await writeFile(`${fakeAccount}.next`, JSON.stringify({
          name: 'private-primary@example.invalid', id: tenant, subscription: tenant, token, login,
        }))
        await rename(`${fakeAccount}.next`, fakeAccount)
      }
      const requestTokens = (consumers, resource) => page.evaluate(async ({consumers, tenant, resource}) =>
        Promise.all(consumers.map(async ({id}) => {
          const response = await fetch(`/api/test-consumer-credentials/${id}?tenant=${tenant}&resource=${resource}`)
          return {status: response.status, text: await response.text()}
        })), {consumers, tenant, resource})

      await setToken({value: bearer})
      assert.equal(JSON.parse((await api(page, 'connect')).text).connected, true)
      const saved = await p.patch()
      const acquireCount = async () => (await commands()).filter(row => row.args[1] === 'get-access-token').length
      const before = await acquireCount()
      assert.deepEqual(await requestTokens([consumerA, consumerB], 'arm'), [
        {status: 204, text: ''}, {status: 204, text: ''},
      ])
      assert.equal(await acquireCount(), before + 1)
      assert.deepEqual(await requestTokens([consumerB], 'cognitive-services'), [{status: 204, text: ''}])
      assert.equal(await acquireCount(), before + 2)

      // End that session so the next Consumer request goes to the CLI again.
      await api(page, 'disconnect')
      await setToken({stderr: `AADSTS50076: ${rawError}`}, {result: {
        name: 'private-primary@example.invalid', id: tenant, subscription: tenant, token: {value: bearer},
      }})
      const {connectionId: sessionId} = JSON.parse((await api(page, 'connect')).text)
      assert.ok(sessionId)
      assert.equal((await api(page, 'recover-tenant', {sessionId, tenantId: 'invalid'})).status, 400)
      assert.equal((await api(page, 'recover-tenant', {sessionId, tenantId: tenant})).status, 409)
      assert.deepEqual(await requestTokens([consumerA], 'arm'), [{status: 502, text: '{"code":"reauth-required"}'}])
      const accountResponses = (await api(page, 'status')).text + (await api(page, 'refresh')).text
      await button(page, 'Refresh').click()
      await page.getByText('Tenant needs reauthentication.', {exact: true}).waitFor()
      await button(page, 'Reauthenticate tenant').click()
      await waitFor('both Consumers retry successfully after tenant recovery', async () => {
        const events = (await p.journal()).filter(row => row.event === 'tenant-recovered')
        return [consumerA, consumerB].every(({id}) => events.some(row => row.consumer === id
          && row.sessionId === sessionId && row.tenantId === tenant && row.retrySucceeded))
      })
      await button(page, 'Reauthenticate tenant').waitFor({state: 'hidden'})
      assert.equal(JSON.parse((await api(page, 'status')).text).connectionId, sessionId)
      const journal = JSON.stringify(await p.journal())
      const patch = await p.patch()
      assert.equal(patch, saved)
      for (const secret of [bearer, rawError]) {
        assert.ok(!accountResponses.includes(secret) && !journal.includes(secret) && !patch.includes(secret))
        assert.ok(!p.outputContains(secret), 'Harness output must not contain credentials')
      }
    })
  } finally {
    await p.stop()
  }
})

test('packed Harness installation matrix', async t => {
  const root = await mkdtemp(join(tmpdir(), 'azure-auth-installation-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const providerPack = await pack(root, provider)
  const autoA = await pack(root, consumerA, { providerPack, insertProvider: true })
  const browser = await chromium.launch(chromiumBin ? { executablePath: chromiumBin } : { channel: 'chrome' })
  t.after(() => browser.close())
  t.diagnostic(`Harness ${run(dsh, ['--version'])}; Node ${process.version}; npm ${run('npm', ['--version'])}; Chromium ${browser.version()}`)

  await t.test('packed Consumer alone activates the provider via the fixed entry', async t => {
    const p = await profile(t, root, browser, 'auto')
    p.install(autoA)
    await p.prepare()
    assert.deepEqual((await p.entries()).direct, [consumerA.name])
    const page = await p.start()
    await verifyPanelsAndService(p, page, [consumerA], 'default')
  })

  const autoB = await pack(root, consumerB, { providerPack, insertProvider: true })
  for (const [name, order, count] of [
    ['two-automatic-consumers', [autoA, autoB], 2],
    ['automatic-provider-first', [providerPack, autoB, autoA], 3],
    ['automatic-provider-last', [autoA, autoB, providerPack], 3],
  ]) {
    await t.test(`${name}: fixed-id inserts are not deduplicated`, async t => {
      const p = await profile(t, root, browser, name)
      for (const tarball of order) p.install(tarball)
      await p.prepare()
      const { entries } = await p.entries()
      assert.equal(entries.filter(entry => entry === '- id: azure-auth').length, count)
      const page = await p.start(savedLabel)
      await verifyPanelsAndService(p, page, [consumerA, consumerB], 'default')
      const failed = await waitFor('duplicate settings namespace must reject the save', async () =>
        (await p.journal()).find(row => row.event === 'save-failed'))
      assert.match(failed.reason, /Configuration for "azure-auth" is overridden/)
      assert.doesNotMatch(await p.patch(), /saved-spike-setting/)
      t.diagnostic(`settings write rejected: ${failed.reason}`)
    })
  }

  const directA = await pack(root, consumerA, { providerPack })
  const directB = await pack(root, consumerB, { providerPack })
  for (const providerFirst of [true, false]) {
    const name = providerFirst ? 'explicit-provider-first' : 'explicit-consumer-first'
    await t.test(`${name}: one service and stable settings`, async t => {
      const p = await profile(t, root, browser, name)
      if (providerFirst) {
        p.install(providerPack)
        await p.prepare()
        assert.deepEqual((await p.entries()).entries, ['- id: azure-auth'])
        await verifyPanelsAndService(p, await p.start(), [])
        await p.stop()
      }
      p.install(directA)
      if (!providerFirst) {
        await p.prepare()
        assert.deepEqual((await p.entries()).entries, ['- id: consumer-a'])
        const page = await p.start()
        await open(page, consumerA)
        assert.equal(await nav(page, provider).count(), 0)
        assert.deepEqual(await p.journal(), [])
        await p.stop()
        p.install(providerPack)
      } else {
        assert.deepEqual((await p.entries()).direct.sort(), [provider.name, consumerA.name].sort())
        await verifyPanelsAndService(p, await p.start(savedLabel), [consumerA], savedLabel)
        assert.match(await p.patch(), /label: saved-spike-setting/)
        await p.stop()
      }
      p.install(directB)
      const { direct, entries } = await p.entries()
      assert.deepEqual(direct.sort(), [provider.name, consumerA.name, consumerB.name].sort())
      assert.deepEqual(entries.sort(), ['- id: azure-auth', '- id: consumer-a', '- id: consumer-b'])
      const page = await p.start(providerFirst ? undefined : savedLabel)
      const instance = await verifyPanelsAndService(p, page, [consumerA, consumerB], savedLabel)
      assert.match(await p.patch(), /label: saved-spike-setting/)

      await p.setProviderEnabled(false)
      await waitFor('provider and both injected fibers must stop', async () => {
        const rows = await p.journal()
        return rows.some(row => row.event === 'provider-stop' && row.instance === instance) &&
          [consumerA, consumerB].every(consumer => rows.some(row => row.event === 'consumer-stop' && row.instance === instance && row.consumer === consumer.id))
      })
      await nav(page, provider).waitFor({ state: 'hidden' })
      const previous = await p.journal()
      for (const consumer of [consumerA, consumerB]) await open(page, consumer)
      await delay(350) // More than three work intervals, after both fibers were disposed.
      assert.deepEqual(await p.journal(), previous, 'no auth-dependent work while unloaded')

      await p.setProviderEnabled(true)
      await nav(page, provider).waitFor()
      await verifyPanelsAndService(p, page, [consumerA, consumerB], savedLabel, instance)
      await p.stop()
      await verifyPanelsAndService(p, await p.start(), [consumerA, consumerB], savedLabel)
      await p.stop()
      p.remove(consumerA)
      assert.deepEqual((await p.entries()).entries.sort(), ['- id: azure-auth', '- id: consumer-b'])
      const remaining = await p.start()
      await verifyPanelsAndService(p, remaining, [consumerB], savedLabel)
      assert.equal(await nav(remaining, consumerA).count(), 0)
      assert.ok(!(await p.journal()).some(row => row.consumer === consumerA.id))
    })
  }
})
