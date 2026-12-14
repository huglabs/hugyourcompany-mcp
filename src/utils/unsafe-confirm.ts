type Env = Record<string, string | undefined>;

// Unset or unknown NODE_ENV counts as production: a missing variable must not open the bypass.
export function assertUnsafeConfirmAllowed(env: Env): { enabled: boolean; error?: string } {
  if (env.MCP_UNSAFE_MODEL_CONFIRM !== 'true') return { enabled: false };
  if (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') return { enabled: true };
  return {
    enabled: false,
    error: `MCP_UNSAFE_MODEL_CONFIRM=true is only allowed with NODE_ENV=development or test (got "${env.NODE_ENV ?? ''}").`,
  };
}
