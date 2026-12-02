import type {AzureTenant} from './contract.js';

export const accountApi = '/api/azure-auth';
export const accountMethods = {
  status: 'GET', refresh: 'GET', connect: 'POST', disconnect: 'POST', 'az-path': 'POST',
  login: 'POST', 'cancel-login': 'POST', 'check-terminal-login': 'POST',
  'recover-tenant': 'POST', 'check-terminal-recovery': 'POST',
} as const;
export type AccountAction = keyof typeof accountMethods;
export interface TenantRecoveryRequest {sessionId: string; tenantId: string}

export type LoginProblem = 'profile-unverified' | 'profile-not-empty' | 'browser-unavailable'
  | 'timed-out' | 'cancelled' | 'failed' | 'terminal-unverified' | 'identity-changed';

export interface TenantRecoveryStatus {
  tenantId: string;
  running?: true;
  problem?: LoginProblem;
  terminalCommand?: string;
}

// Browser projection only. Never include a session, account identity or raw CLI output.
export interface AccountStatus {
  azPath: string;
  connected: boolean;
  connectionId?: string; // Opaque revision; only used to reject stale inventory.
  wantsConnection: boolean;
  writable: boolean;
  cli: 'missing' | 'invalid-path' | 'unsupported-platform' | 'cli-error' | 'signed-out' | 'unsupported-account' | 'ready';
  executable?: {path: string; version: string};
  signingIn?: true;
  loginProblem?: LoginProblem;
  terminalCommand?: string;
  inventory?: readonly AzureTenant[];
  inventoryUnavailable?: true;
  tenantRecovery?: readonly TenantRecoveryStatus[];
}
