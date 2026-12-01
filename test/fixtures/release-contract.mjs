import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { runInNewContext } from 'node:vm'

// Follow the package export in the same standalone install as the Consumer.
// The contract must not load the host, CLI, Node built-ins or anything else.
const contractUrl = import.meta.resolve('dsh-azure-auth/contract')
const hook = registerHooks({
  resolve(specifier, context, next) {
    assert.notEqual(context.parentURL, contractUrl, `Contract imported ${specifier}`)
    return next(specifier, context)
  },
})
try {
  const { AZURE_AUTH_CONTRACT_VERSION, isAzureAuthError } = await import('dsh-azure-auth/contract')
  assert.equal(AZURE_AUTH_CONTRACT_VERSION, 1)
  const foreignError = runInNewContext(`Object.assign(new Error('Sign in again'), {
    name: 'AzureAuthError', code: 'reauth-required', tenantId: '01234567-89ab-cdef-0123-456789abcdef',
  })`)
  assert.equal(foreignError instanceof Error, false)
  assert.equal(isAzureAuthError(foreignError), true)
  assert.equal(isAzureAuthError({ name: 'AzureAuthError', message: 'Not signed in', code: 'signed-out' }), true)
  const throwingError = { name: 'AzureAuthError', message: 'Failure', get code() { throw new Error('Unreadable') } }
  for (const invalid of [null, throwingError, new Error('Failure'), { ...foreignError, message: 'Failure', code: 'unknown' },
    { name: 'AzureAuthError', code: 'signed-out' }, { ...foreignError, message: 'Failure', tenantId: 1 }]) {
    assert.equal(isAzureAuthError(invalid), false)
  }
} finally {
  hook.deregister()
}
