#!/usr/bin/env node
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

const primaryFile = process.env.AZURE_AUTH_FAKE_ACCOUNT
const dir = process.env.AZURE_CONFIG_DIR
const isolated = dir && basename(dirname(dir)).startsWith('dsh-azure-tenant-')
const accountFile = isolated ? join(dir, 'account.json') : primaryFile
const read = () => existsSync(accountFile) ? JSON.parse(readFileSync(accountFile, 'utf8')) : {}
const args = process.argv.slice(2)
const account = args[0] === 'account' ? read() : undefined
appendFileSync(process.env.AZURE_AUTH_FAKE_LOG, JSON.stringify({
  path: process.argv[1], args, pid: process.pid, configDir: process.env.AZURE_CONFIG_DIR,
}) + '\n')
const tenantLogin = args[0] === 'login' && args[1] === '--tenant'
switch ((tenantLogin ? [args[0], ...args.slice(3).filter(arg => arg !== '--allow-no-subscriptions')] : args).join(' ')) {
  case '--version':
    console.log('azure-cli 2.80.0')
    break
  case 'account show --output json --only-show-errors': {
    const {name, subscription, slow, id, homeTenantId} = account
    if (slow) {
      const child = spawn(process.execPath, ['-e', `
        const {existsSync, writeFileSync} = require('node:fs');
        const [gate, marker] = process.argv.slice(1);
        const timer = setInterval(() => {
          if (existsSync(gate)) {
            writeFileSync(marker, 'completed');
            clearInterval(timer);
          }
        }, 20);
        setTimeout(() => clearInterval(timer), 15_000).unref();
      `, slow.gate, slow.marker], {stdio: 'ignore'});
      await once(child, 'exit');
    }
    if (account.showError) {
      console.error(account.showError)
      process.exitCode = 2
    } else if (!name) {
      console.error("ERROR: Please run 'az login' to setup account.")
      process.exitCode = 1
    } else {
      console.log(JSON.stringify({
        user: {name, type: 'user'}, id: subscription, tenantId: id, homeTenantId, environmentName: 'AzureCloud',
      }))
    }
    break
  }
  case 'account list --all --output json --only-show-errors':
    while (account.listGate && !existsSync(account.listGate)) await delay(20)
    console.log(JSON.stringify(account.subscriptions ?? []))
    break
  case 'login --output none':
  case 'login --use-device-code --output none': {
    const {login} = tenantLogin ? JSON.parse(readFileSync(primaryFile, 'utf8')) : read()
    if (!login || (tenantLogin && !isolated)) {
      process.exitCode = 2
      break
    }
    if (login.noBrowser && !args.includes('--use-device-code')) {
      process.stderr.write('Found no browser in ')
      await delay(30)
      process.stderr.write('current environment: private-device-code\n')
      await delay(2000) // Simulate waiting for device-code sign-in until the host stops the process.
    }
    while (login.gate && !existsSync(login.gate)) await delay(20)
    writeFileSync(accountFile, JSON.stringify(login.result))
    break
  }
  default: {
    const [, command, tenantFlag, tenant, resourceFlag, resource, ...flags] = args
    if (args[0] !== 'account' || command !== 'get-access-token' || tenantFlag !== '--tenant'
      || resourceFlag !== '--resource' || flags.join(' ') !== '--output json --only-show-errors') {
      process.exitCode = 2
      break
    }
    const {value = 'synthetic-bearer', ttl = 3600, stderr, output = {}, gate} = account.token ?? {}
    while (gate && !existsSync(gate)) await delay(20)
    if (stderr) {
      console.error(stderr)
      process.exitCode = 1
    } else {
      console.log(JSON.stringify({accessToken: value, tokenType: 'Bearer', tenant, resource,
        expires_on: Math.floor(Date.now() / 1000) + ttl, ...output}))
    }
  }
}
