// Wrapper around the plugin that logs what each entry's createDependencies sees to DISCOVERY_PROBE_LOG.

import type { CreateDependenciesContext } from "@nx/devkit";
import { appendFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import plugin = require("../../src");
import { registrationOf } from "../../src/graph/registration";
import type { ProbeRecord } from "./fixtures";

const probe = {
  // Read the plugin's getter so each entry still receives its own registration.
  get createNodes() {
    return plugin.createNodes;
  },
  createDependencies(this: unknown, options: unknown, context: CreateDependenciesContext) {
    const dependencies = plugin.createDependencies.call(this, options, context);
    const discovery = registrationOf(this).graphForDependencies(context.workspaceRoot)?.discovery;
    const root = context.workspaceRoot;
    const record: ProbeRecord = {
      workspaces: (discovery?.workspaces ?? []).map((workspace) => [
        workspace.root,
        workspace.members.map((member) => relative(root, dirname(member.manifest_path)) || "."),
      ]),
      pathDependencies: (discovery?.pathDependencyReports ?? []).map((report) => report.manifest),
    };
    appendFileSync(process.env.DISCOVERY_PROBE_LOG, `${JSON.stringify(record)}\n`);
    return dependencies;
  },
  preTasksExecution: plugin.preTasksExecution,
};

export = probe;
