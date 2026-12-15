/** Generates a pnpm 9+ lockfile with `left-pad` and optionally `@convesoft/nx-rust@<version>` -> `tslib`. */
export function pnpmLockfile(
  version: string | null,
  integrity: { tslib?: string; leftPad?: string } = {},
): string {
  const tslib =
    integrity.tslib ??
    "sha512-1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111==";
  const leftPad =
    integrity.leftPad ??
    "sha512-2222222222222222222222222222222222222222222222222222222222222222222222222222222222222222==";
  const plugin = version === null ? [] : [`'@convesoft/nx-rust@${version}'`];
  const pluginIntegrity = `sha512-${Buffer.from(version ?? "")
    .toString("base64")
    .replace(/=/g, "")
    .padEnd(86, "3")}==`;
  return [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: true",
    "  excludeLinksFromLockfile: false",
    "",
    "importers:",
    "",
    "  .:",
    "    devDependencies:",
    ...(version === null
      ? []
      : [
          "      '@convesoft/nx-rust':",
          `        specifier: ${version}`,
          `        version: ${version}`,
        ]),
    "      left-pad:",
    "        specifier: 1.3.0",
    "        version: 1.3.0",
    "",
    "packages:",
    "",
    ...plugin.flatMap((key) => [
      `  ${key}:`,
      `    resolution: {integrity: ${pluginIntegrity}}`,
      "",
    ]),
    "  left-pad@1.3.0:",
    `    resolution: {integrity: ${leftPad}}`,
    "",
    "  tslib@2.9.1:",
    `    resolution: {integrity: ${tslib}}`,
    "",
    "snapshots:",
    "",
    ...plugin.flatMap((key) => [`  ${key}:`, "    dependencies:", "      tslib: 2.9.1", ""]),
    "  left-pad@1.3.0: {}",
    "",
    "  tslib@2.9.1: {}",
    "",
  ].join("\n");
}
