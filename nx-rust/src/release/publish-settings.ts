// Credentials authenticate to a registry without choosing which registry a name stands for.
const credential =
  /^CARGO_(REGISTRY|REGISTRIES_[A-Za-z0-9_]+)_(TOKEN|CREDENTIAL_PROVIDER)$|^CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS$/;

// @mara implements REQ-RELEASE
export function isCargoSetting(name: string): boolean {
  return (
    (name.startsWith("CARGO") ||
      name.startsWith("__CARGO") ||
      name.startsWith("RUSTUP_") ||
      name === "HOME" ||
      name === "PATH") &&
    !credential.test(name)
  );
}

export function settingDifferences(
  a: NodeJS.ProcessEnv,
  b: NodeJS.ProcessEnv,
  ignored: readonly string[] = [],
): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((name) => isCargoSetting(name) && !ignored.includes(name) && a[name] !== b[name])
    .sort();
}

// Keep every raw variable when any Cargo setting references another variable with `$`.
export function dotenvSettings(raw: Readonly<Record<string, string>>): Record<string, string> {
  const settings = Object.entries(raw).filter(([name]) => isCargoSetting(name));
  return Object.fromEntries(
    settings.some(([, value]) => value.includes("$")) ? Object.entries(raw) : settings,
  );
}

export function dotenvDifferences(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((name) => a[name] !== b[name])
    .sort();
}
