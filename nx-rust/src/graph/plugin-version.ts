import { isDeepStrictEqual } from "node:util";
import { compareText, formatList, isRecord, pushMap } from "../common";
import { pluginOptions } from "../executors/command";
import type { CargoGraph } from "./projects";
import { entryName } from "./target-defaults";
import {
  loadTargetDefaultsInternals,
  type OptionOrigin,
  type OptionPlace,
  optionOrigins,
  pluginEntryName,
  type TargetDefaultsContext,
  type TargetDefaultsInternals,
} from "./target-defaults-layers";
import { targetCargoMetadataKey } from "./targets";

type StrayOption = OptionPlace & { projectName: string };

const reasonFor = (option: string) =>
  `Only nx-rust sets this option: ${pluginOptions.get(option)}.`;

const differs = (
  option: string,
  merged: Record<string, unknown> | undefined,
  own: Record<string, unknown> | undefined,
): boolean =>
  isRecord(merged) &&
  Object.prototype.hasOwnProperty.call(merged, option) &&
  !isDeepStrictEqual(merged[option], own?.[option]);

// @mara implements REQ-UNKNOWN-METADATA-OPTIONS
export async function failOnPluginOptions(
  graph: CargoGraph,
  context: TargetDefaultsContext,
  plugin: unknown,
  loadInternals: () => TargetDefaultsInternals = () =>
    loadTargetDefaultsInternals(context.workspaceRoot),
): Promise<void> {
  const byRoot = new Map(
    Object.entries(context.projects).map(([name, project]) => [project.root, { name, project }]),
  );
  const stray: StrayOption[] = [];
  for (const own of graph.projects) {
    const merged = byRoot.get(own.root);
    if (merged === undefined) continue;
    for (const [target, inferred] of Object.entries(own.targets)) {
      const cfg = merged.project.targets?.[target];
      if (
        !cfg ||
        inferred.metadata?.[targetCargoMetadataKey] === undefined ||
        cfg.executor !== inferred.executor
      ) {
        continue;
      }
      for (const option of pluginOptions.keys()) {
        const place = { project: own, projectName: merged.name, target, option };
        if (differs(option, cfg.options, inferred.options)) stray.push(place);
        for (const [name, values] of Object.entries(cfg.configurations ?? {})) {
          if (differs(option, values, inferred.configurations?.[name]))
            stray.push({ ...place, configuration: name });
        }
      }
    }
  }
  if (stray.length === 0) return;
  const origins = await optionOrigins(stray, context, pluginEntryName(plugin), loadInternals());
  const targetLabel = ({ target, configuration }: StrayOption) =>
    configuration === undefined ? `"${target}"` : `"${target}" (configuration "${configuration}")`;
  const projectLabel = ({ projectName, project }: StrayOption) =>
    `${projectName} (${project.manifest})`;
  const originLabel = (origin: OptionOrigin) => {
    if ("file" in origin) return `The file ${origin.file}`;
    const name = entryName(origin);
    return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
  };
  const messages = [...pluginOptions.keys()].flatMap((option) => {
    const groups = new Map<string, { origin?: OptionOrigin; places: StrayOption[] }>();
    stray.forEach((place, index) => {
      if (place.option !== option) return;
      const origin = origins[index];
      const id = origin === undefined ? "" : JSON.stringify(origin);
      const group = groups.get(id) ?? { origin, places: [] };
      group.places.push(place);
      groups.set(id, group);
    });
    const known = [...groups.values()]
      .filter((g): g is { origin: OptionOrigin; places: StrayOption[] } => Boolean(g.origin))
      .map(({ origin, places }) => ({ name: originLabel(origin), places }))
      .sort((a, b) => compareText(a.name, b.name))
      .map(({ name, places }) => {
        const byProject = new Map<string, string[]>();
        for (const place of places) pushMap(byProject, projectLabel(place), targetLabel(place));
        return [
          `${name} sets the option "${option}" on targets that nx-rust infers. ${reasonFor(option)} Remove it there. It reaches:`,
          ...[...byProject].map(([project, targets]) => `  - ${project}: ${formatList(targets)}`),
        ].join("\n");
      });
    const unknown = groups.get("")?.places ?? [];
    if (unknown.length === 0) return known;
    return [
      ...known,
      [
        `These targets that nx-rust infers have the option "${option}", and nx-rust cannot tell which configuration sets it, such as another plugin listed in nx.json. ${reasonFor(option)} For each, run the command given, look under "sourceMap" for the file and entry, and remove it there:`,
        ...unknown.map(
          (p) =>
            `  - ${targetLabel(p)} of ${projectLabel(p)}: \`nx show target ${p.projectName}:${p.target} --json\``,
        ),
      ].join("\n"),
    ];
  });
  throw new Error(messages.join("\n\n"));
}
