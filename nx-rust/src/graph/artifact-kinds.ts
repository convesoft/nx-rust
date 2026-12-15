import type { CargoPackage, CargoTarget } from "../cargo/metadata";
import type { ArtifactKind } from "./settings";

export interface ArtifactSubject {
  pkg?: CargoPackage;
  settings?: { artifacts?: readonly ArtifactKind[] };
}

const artifactPackages: Readonly<Record<ArtifactKind, string>> = {
  napi: "napi",
  wasm: "wasm-bindgen",
};

// Inferred from a cdylib target plus a direct normal dependency on napi / wasm-bindgen;
// `[package.metadata.nx].artifacts` replaces inference.
// @mara implements REQ-ARTIFACT-TARGETS
export function producesArtifact(subject: ArtifactSubject, kind: ArtifactKind): boolean {
  const { pkg } = subject;
  if (pkg === undefined) return false;
  const artifacts = subject.settings?.artifacts;
  if (artifacts !== undefined) return artifacts.includes(kind);
  return (
    pkg.targets.some((target) => target.kind.includes("cdylib")) &&
    pkg.dependencies.some(
      (dependency) => dependency.name === artifactPackages[kind] && dependency.kind === null,
    )
  );
}

/** `artifacts` from `[package.metadata.nx]` in `cargo metadata`, for callers without parsed settings. */
export function reportedArtifacts(pkg: CargoPackage): ArtifactKind[] | undefined {
  const artifacts = (pkg.metadata as { nx?: { artifacts?: unknown } } | null)?.nx?.artifacts;
  return Array.isArray(artifacts)
    ? artifacts.filter((kind): kind is ArtifactKind => kind === "napi" || kind === "wasm")
    : undefined;
}

export function isBinaryTarget(target: CargoTarget): boolean {
  return target.kind.includes("bin");
}

export function targetStem(name: string): string {
  return name.replace(/-/g, "_");
}

export function shellQuote(value: string): string {
  return `'${value.split("'").join(`'"'"'`)}'`;
}
