import type {Context} from '@deepseek-ai/cordis';
import {AZURE_AUTH_CONTRACT_VERSION, AZURE_AUTH_SERVICE, type AzureAuthService} from './contract.js';

export function apply(ctx: Context): void {
  const service: AzureAuthService = {
    contractVersion: AZURE_AUTH_CONTRACT_VERSION,
    current: () => undefined,
  };
  ctx.provide(AZURE_AUTH_SERVICE, service);
}
