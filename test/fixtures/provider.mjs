import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'

export const Config = z.object({ label: z.string().default('default').volatile() })

export function apply(ctx, config) {
  const instance = randomUUID()
  const record = (event, details = {}) => appendFileSync(process.env.AZURE_AUTH_SPIKE_LOG,
    JSON.stringify({ event, instance, ...details }) + '\n')
  ctx.effect(() => {
    record('provider-start')
    return () => record('provider-stop')
  })
  ctx.provide('azureAuth', {
    work(consumer) { record('work', { consumer, label: config.label.get() }) },
    stopped(consumer) { record('consumer-stop', { consumer }) },
  })
  if (process.env.AZURE_AUTH_SPIKE_SEED) {
    ctx.inject(['settings'], async scope => {
      try {
        await scope.settings.update('azure-auth', { label: process.env.AZURE_AUTH_SPIKE_SEED })
        record('saved')
      } catch (error) {
        record('save-failed', { reason: error.message })
      }
    })
  }
}
