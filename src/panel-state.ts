export const accountApi = '/api/azure-auth';
export const accountMethods = {status: 'GET', connect: 'POST', disconnect: 'POST', 'az-path': 'POST'} as const;
export type AccountAction = keyof typeof accountMethods;

// Browser projection only. Never include a session, account identity or raw CLI output.
export interface AccountStatus {
  azPath: string;
  connected: boolean;
  wantsConnection: boolean;
  writable: boolean;
  cli: 'missing' | 'invalid-path' | 'unsupported-platform' | 'cli-error' | 'signed-out' | 'unsupported-account' | 'ready';
  executable?: {path: string; version: string};
}
