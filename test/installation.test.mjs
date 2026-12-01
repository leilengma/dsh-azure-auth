import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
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
    ...(releaseConsumer && { devDependencies: { '@deepseek-ai/cordis': '4.1.0', '@types/node': '22.19.1' } }),
  }))
  const entries = insertProvider ? [provider, plugin] : [plugin]
  await writeFile(join(dir, 'cordis.patch.yml'), '- insert:\n' + entries.map(({ id, name }) =>
    `    - id: ${id}\n      name: ${name}\n`).join(''))
  if (releaseConsumer) {
    await copyFile(fixture('release-consumer.mts'), join(dir, 'host.mts'))
    await copyFile(fixture('release-contract.mjs'), join(dir, 'release-contract.mjs'))
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir })
    run(process.execPath, ['release-contract.mjs'], { cwd: dir })
    run(process.execPath, [join(projectDir, 'node_modules/typescript/bin/tsc'),
      '--strict', '--module', 'nodenext', '--target', 'es2022', 'host.mts'], { cwd: dir })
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

async function profile(t, root, browser, name) {
  const home = join(root, name)
  const workspace = join(home, 'workspace')
  const profileDir = join(home, 'profiles', 'web')
  const patch = join(profileDir, 'cordis.patch.yml')
  const log = join(home, 'events.jsonl')
  const bootEnv = { ...env, DSH_HOME: home, AZURE_AUTH_SPIKE_LOG: log }
  await mkdir(workspace, { recursive: true })
  await writeFile(log, '')
  let server, context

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
    let output = '', spawnError
    server.once('error', error => { spawnError = error })
    const onData = chunk => { output += chunk }
    server.stdout.setEncoding('utf8').on('data', onData)
    server.stderr.setEncoding('utf8').on('data', onData)
    let url
    try {
      url = await waitFor('Harness web did not start', () => {
        if (spawnError) throw spawnError
        assert.equal(server.exitCode ?? server.signalCode, null, output.replace(/token=\S+/g, 'token=[redacted]'))
        const address = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)\r?$/m.exec(output)?.[1]
        return address && new URL(address)
      })
    } finally {
      server.stdout.off('data', onData).resume()
      server.stderr.off('data', onData).resume()
    }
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

test('packed release candidate loads without Foundry and serves a v1 Consumer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'azure-auth-release-'))
  let browser
  t.after(async () => {
    try { await browser?.close() } finally { await rm(root, { force: true, recursive: true }) }
  })
  const providerFilename = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', root], { cwd: projectDir }))[0].filename
  const providerPack = join(root, providerFilename)
  browser = await chromium.launch(chromiumBin ? { executablePath: chromiumBin } : { channel: 'chrome' })
  const p = await profile(t, root, browser, 'release')
  try {
    p.install(providerPack)
    await p.prepare()
    assert.deepEqual((await p.entries()).entries, ['- id: azure-auth'])
    const page = await p.start()
    await open(page, provider)
    await page.getByText('Azure account not connected.', { exact: true }).waitFor()
    await p.stop()

    const consumerPack = await pack(root, consumerA, { providerPack, releaseConsumer: true })
    p.install(consumerPack)
    assert.deepEqual((await p.entries()).entries.sort(), ['- id: azure-auth', '- id: consumer-a'])
    const withConsumer = await p.start()
    await open(withConsumer, consumerA)
    await withConsumer.getByRole('button', { name: 'Open Azure Account', exact: true }).click()
    await heading(withConsumer, provider).waitFor()
    const report = await waitFor('Consumer did not detect the provider', async () =>
      (await p.journal()).find(row => row.event === 'release-consumer'))
    assert.deepEqual(report, { event: 'release-consumer', version: 1, state: 'disconnected' })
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
