import type {} from '@deepseek-ai/cordis';

export const AZURE_AUTH_SERVICE = 'azureAuth';
export const AZURE_AUTH_PLUGIN_ID = 'azure-auth';
export const AZURE_AUTH_PANEL = AZURE_AUTH_PLUGIN_ID;
export const AZURE_AUTH_CONTRACT_VERSION = 1;

/** Fixed token audiences. Only a dsh-azure-auth release adds one. */
export type AzureResource = 'arm' | 'cognitive-services';

export interface AzureAuthService {
  /** Major contract version; Consumers refuse unknown values. */
  readonly contractVersion: number;
  /** The live session, or undefined when the Azure connection is not usable. */
  current(): AzureSession | undefined;
}

export interface AzureSession {
  /** Opaque and unique per session. Never derived reversibly from account data. */
  readonly id: string;
  /** Aborts permanently when this session ends. */
  readonly signal: AbortSignal;
  /** Enabled public-cloud subscriptions grouped by tenant, read fresh. */
  inventory(signal: AbortSignal): Promise<readonly AzureTenant[]>;
  /** Tenant-scoped Entra access token for one fixed Resource. */
  getToken(tenantId: string, resource: AzureResource, signal: AbortSignal): Promise<AzureToken>;
  /** Drop a rejected cached token. No-op for an unknown token. */
  invalidateToken(token: AzureToken): void;
}

export interface AzureTenant {
  readonly tenantId: string; // lower-case GUID
  readonly subscriptions: readonly AzureSubscription[];
}

export interface AzureSubscription {
  readonly subscriptionId: string; // lower-case GUID
  readonly subscriptionName?: string;
}

export interface AzureToken {
  readonly value: string; // host memory only; never log, persist or send to a browser
  readonly expiresAt: number; // epoch ms
  readonly tenantId: string;
  readonly resource: AzureResource;
}

const azureAuthErrorCodes = [
  'session-ended',
  'signed-out',
  'reauth-required',
  'no-access-in-tenant',
  'invalid-request',
  'cli-error',
] as const;

export type AzureAuthErrorCode = typeof azureAuthErrorCodes[number];

export interface AzureAuthError extends Error {
  readonly name: 'AzureAuthError';
  readonly code: AzureAuthErrorCode;
  readonly tenantId?: string;
}

/** Recognizes v1 errors structurally, including errors from another plugin or realm. */
export function isAzureAuthError(error: unknown): error is AzureAuthError {
  if (typeof error !== 'object' || error === null) return false;
  try {
    const fields: Partial<Record<keyof AzureAuthError, unknown>> = error;
    const {name, message, code, tenantId, stack} = fields;
    return name === 'AzureAuthError'
      && typeof message === 'string'
      && azureAuthErrorCodes.some(known => known === code)
      && (tenantId === undefined || typeof tenantId === 'string')
      && (stack === undefined || typeof stack === 'string');
  } catch {
    // Unknown thrown values can have getters or proxy traps that throw.
    return false;
  }
}

// Keep browser consumers independent of Cordis at runtime (the import above is type-only).
declare module '@deepseek-ai/cordis' {
  interface Context {
    azureAuth: AzureAuthService;
  }
  interface Events {
    /** The new current session, or undefined when none is usable. */
    'azure-auth/connection-changed'(session: AzureSession | undefined): void;
    /** A tenant reauthentication succeeded; retry work for that tenant. */
    'azure-auth/tenant-recovered'(sessionId: string, tenantId: string): void;
  }
}
