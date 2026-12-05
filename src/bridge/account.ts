// Sanitized ChatGPT account/auth status for the phone.
// Mirrors phodex-bridge/src/account-status.js: token-bearing fields never leave
// the bridge, but the phone still learns whether a re-login is needed.

export type AccountStatusValue = "authenticated" | "pending_login" | "expired" | "not_logged_in";

export interface HostCapabilities {
  desktopHandoff: boolean;
  displayWake: boolean;
  keepAwake: boolean;
  hostBrowserLogin: boolean;
  bridgeUpdate: boolean;
}

export interface AccountStatus {
  status: AccountStatusValue;
  authMethod: string | null;
  email: string | null;
  planType: string | null;
  loginInFlight: boolean;
  needsReauth: boolean;
  tokenReady: boolean;
  expiresAt: number | null;
  requiresOpenaiAuth: boolean;
  bridgeVersion: string | null;
  bridgeLatestVersion: string | null;
  codexTransportMode: string | null;
  hostPlatform: string;
  hostCapabilities: HostCapabilities;
}

interface AnyRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstNonEmpty(values: unknown[]): string {
  for (const value of values) {
    const normalized = normalizeString(value);
    if (normalized) return normalized;
  }
  return "";
}

function isChatGPTAuthMethod(authMethod: unknown): boolean {
  const normalized = normalizeString(authMethod).toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized === "chatgpt" || normalized === "chatgptauthtokens";
}

function hasExplicitAccountLogin(account: unknown): boolean {
  if (!isRecord(account)) return false;
  if (account.loggedIn === true || account.logged_in === true || account.isLoggedIn === true) return true;
  if (account.loggedIn === false || account.logged_in === false || account.isLoggedIn === false) return false;
  return Boolean(normalizeString(account.email));
}

export function normalizeHostPlatform(platform: unknown): string {
  switch (platform) {
    case "darwin":
    case "macos":
      return "macos";
    case "linux":
      return "linux";
    case "win32":
    case "windows":
      return "windows";
    default:
      return "unknown";
  }
}

export function deriveHostCapabilities(platform: unknown): HostCapabilities {
  const isMacOS = normalizeHostPlatform(platform) === "macos";
  return {
    desktopHandoff: isMacOS,
    displayWake: isMacOS,
    keepAwake: isMacOS,
    hostBrowserLogin: isMacOS,
    bridgeUpdate: isMacOS,
  };
}

export interface ComposeAccountStatusInput {
  accountRead?: unknown;
  authStatus?: unknown;
  loginInFlight?: boolean;
  bridgeVersionInfo?: unknown;
  transportMode?: string | null;
  hostPlatform?: string | null;
  bridgePackageVersion?: string;
}

export function composeAccountStatus(input: ComposeAccountStatusInput = {}): AccountStatus {
  const accountRead = isRecord(input.accountRead) ? input.accountRead : null;
  const authStatus = isRecord(input.authStatus) ? input.authStatus : null;
  const account = accountRead && isRecord(accountRead.account) ? accountRead.account : null;
  const bridgeVersionInfo = isRecord(input.bridgeVersionInfo) ? input.bridgeVersionInfo : null;
  const loginInFlight = Boolean(input.loginInFlight);

  const authToken = normalizeString(authStatus?.authToken);
  const hasAccountLogin = hasExplicitAccountLogin(account);
  const authMethod = firstNonEmpty([
    normalizeString(authStatus?.authMethod),
    normalizeString(account?.type),
  ]) || null;
  const tokenReady = Boolean(authToken) && isChatGPTAuthMethod(authMethod);
  const requiresOpenaiAuth = Boolean(accountRead?.requiresOpenaiAuth || authStatus?.requiresOpenaiAuth);
  const hasPriorLoginContext = hasAccountLogin || Boolean(authMethod);
  const needsReauth = !loginInFlight && requiresOpenaiAuth && hasPriorLoginContext && !tokenReady;
  const isAuthenticated = !needsReauth && (tokenReady || hasAccountLogin);
  const status: AccountStatusValue = isAuthenticated
    ? "authenticated"
    : loginInFlight
      ? "pending_login"
      : needsReauth
        ? "expired"
        : "not_logged_in";

  const hostPlatform = normalizeHostPlatform(input.hostPlatform);
  return {
    status,
    authMethod,
    email: normalizeString(account?.email) || null,
    planType: normalizeString(account?.planType) || null,
    loginInFlight,
    needsReauth,
    tokenReady,
    expiresAt: null,
    requiresOpenaiAuth,
    bridgeVersion: firstNonEmpty([
      normalizeString(bridgeVersionInfo?.bridgeVersion),
      normalizeString(input.bridgePackageVersion),
    ]) || null,
    bridgeLatestVersion: normalizeString(bridgeVersionInfo?.bridgeLatestVersion) || null,
    codexTransportMode: normalizeString(input.transportMode) || null,
    hostPlatform,
    hostCapabilities: deriveHostCapabilities(hostPlatform),
  };
}

function cloneSettings<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => cloneSettings(entry)) as unknown as T;
  if (isRecord(value)) {
    const out: AnyRecord = {};
    for (const [key, entry] of Object.entries(value)) out[key] = cloneSettings(entry);
    return out as T;
  }
  return value;
}

/** Full snapshot with the token fields dropped. */
export function redactAuthStatus(
  authStatus: unknown,
  extras: Omit<ComposeAccountStatusInput, "authStatus"> = {},
): AccountStatus {
  const composed = composeAccountStatus({ ...extras, authStatus });
  // Deliberately rebuilt field by field so a future auth response field cannot
  // leak a token by simply being spread through.
  return {
    status: composed.status,
    authMethod: composed.authMethod,
    email: composed.email,
    planType: composed.planType,
    loginInFlight: composed.loginInFlight,
    needsReauth: composed.needsReauth,
    tokenReady: composed.tokenReady,
    expiresAt: composed.expiresAt,
    requiresOpenaiAuth: composed.requiresOpenaiAuth,
    bridgeVersion: composed.bridgeVersion,
    bridgeLatestVersion: composed.bridgeLatestVersion,
    codexTransportMode: composed.codexTransportMode,
    hostPlatform: composed.hostPlatform,
    hostCapabilities: cloneSettings(composed.hostCapabilities),
  };
}

export interface AuthStatusSettledInput {
  accountReadResult?: { status: string; value?: unknown; reason?: unknown };
  authStatusResult?: { status: string; value?: unknown; reason?: unknown };
  loginInFlight?: boolean;
  bridgeVersionInfo?: unknown;
  transportMode?: string | null;
  hostPlatform?: string | null;
  bridgePackageVersion?: string;
}

export class AuthStatusError extends Error {
  errorCode: string;

  constructor(message: string, errorCode: string) {
    super(message);
    this.name = "AuthStatusError";
    this.errorCode = errorCode;
  }
}

/**
 * Collapses settle-style results into one safe snapshot so a single failing
 * RPC does not hide the account state, and both failing surfaces a real error.
 */
export function composeSanitizedAuthStatusFromSettledResults(
  input: AuthStatusSettledInput = {},
): AccountStatus {
  const accountRead = input.accountReadResult?.status === "fulfilled"
    ? normalizeAccountRead(input.accountReadResult.value)
    : null;
  const authStatus = input.authStatusResult?.status === "fulfilled"
    ? input.authStatusResult.value
    : null;

  if (!accountRead && !authStatus) {
    throw new AuthStatusError(
      "Unable to read ChatGPT account status from the bridge.",
      "auth_status_unavailable",
    );
  }

  return redactAuthStatus(authStatus, {
    accountRead,
    loginInFlight: Boolean(input.loginInFlight),
    bridgeVersionInfo: input.bridgeVersionInfo ?? null,
    transportMode: input.transportMode ?? null,
    hostPlatform: input.hostPlatform ?? null,
    bridgePackageVersion: input.bridgePackageVersion,
  });
}

/** `account/read` may answer with the account inline or nested under `account`. */
export function normalizeAccountRead(value: unknown): AnyRecord | null {
  if (!isRecord(value)) return null;
  if (isRecord(value.account)) return value;
  const accountKeys = ["email", "planType", "type", "loggedIn", "logged_in", "isLoggedIn"];
  const inline = accountKeys.filter((key) => value[key] !== undefined);
  if (inline.length >= 2) {
    const account: AnyRecord = {};
    for (const key of accountKeys) {
      if (value[key] !== undefined) account[key] = value[key];
    }
    const rest = { ...value };
    for (const key of accountKeys) delete rest[key];
    return { ...rest, account };
  }
  return value;
}
