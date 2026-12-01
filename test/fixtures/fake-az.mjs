#!/usr/bin/env node
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {appendFileSync, readFileSync} from 'node:fs'

const read = () => JSON.parse(readFileSync(process.env.AZURE_AUTH_FAKE_ACCOUNT, 'utf8'))
const args = process.argv.slice(2)
const account = args[0] === 'account' ? read() : undefined
appendFileSync(process.env.AZURE_AUTH_FAKE_LOG, JSON.stringify({path: process.argv[1], args, pid: process.pid}) + '\n')
switch (args.join(' ')) {
  case '--version':
    console.log('azure-cli 2.80.0')
    break
  case 'account show --output json --only-show-errors': {
    const {name, subscription, slow, id} = account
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
    if (!name) {
      console.error("ERROR: Please run 'az login' to setup account.")
      process.exitCode = 1
    } else {
      console.log(JSON.stringify({
        user: {name, type: 'user'}, id: subscription, tenantId: id, environmentName: 'AzureCloud',
      }))
    }
    break
  }
  default:
    process.exitCode = 2
}
