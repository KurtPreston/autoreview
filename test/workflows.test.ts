import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseDocument } from "yaml";
import { fill, template } from "../src/add/files.ts";

const HERE = new URL("..", import.meta.url).pathname;

/** Return all validation errors for a YAML workflow, action, or step-fragment string. */
function validateYaml(text: string, kind: "workflow" | "action" | "steps"): string[] {
  // Catch unexpanded {{name}} template slots before YAML parses them as nested flow mappings
  const placeholder = text.match(/(?<!\$)\{\{\w+\}\}/);
  if (placeholder) {
    return [`contains an unexpanded template placeholder: ${placeholder[0]}`];
  }

  // Parse strictly so syntax errors, warnings, and duplicate keys are caught
  const doc = parseDocument(text, { uniqueKeys: true });
  const errors = [
    ...doc.errors.map((error) => `YAML error: ${error.message}`),
    ...doc.warnings.map((warning) => `YAML warning: ${warning.message}`),
  ];
  if (errors.length > 0) {
    return errors;
  }

  // Validate top-level shape for the expected file kind
  const data: unknown = doc.toJS();
  if (kind === "steps") {
    if (!Array.isArray(data) || data.length === 0) {
      errors.push("expected a non-empty list of steps");
    }
  } else if (!isRecord(data)) {
    errors.push("expected a top-level YAML mapping");
    return errors;
  } else if (kind === "workflow") {
    checkWorkflowShape(data, errors);
  } else if (kind === "action") {
    checkActionShape(data, errors);
  }

  // Walk every parsed scalar to catch expressions truncated by YAML comments or leftover slots
  walkStrings(data, "$", (value, path) => {
    checkExpressions(value, path, errors);
  });
  return errors;
}

/** Check required top-level fields of a GitHub/Gitea Actions workflow. */
function checkWorkflowShape(data: Record<string, unknown>, errors: string[]): void {
  if (typeof data.name !== "string" || data.name.trim() === "") {
    errors.push("workflow is missing a non-empty name");
  }
  if (data.on === undefined || data.on === null) {
    errors.push("workflow is missing an 'on' trigger");
  }
  if (!isRecord(data.jobs) || Object.keys(data.jobs).length === 0) {
    errors.push("workflow is missing a non-empty 'jobs' mapping");
    return;
  }
  for (const [jobName, job] of Object.entries(data.jobs)) {
    if (!isRecord(job)) {
      errors.push(`job '${jobName}' must be a mapping`);
    } else if (job.uses === undefined && (!job["runs-on"] || !Array.isArray(job.steps))) {
      errors.push(`job '${jobName}' must define 'runs-on' and 'steps'`);
    }
  }
}

/** Check required top-level fields of a composite action.yml. */
function checkActionShape(data: Record<string, unknown>, errors: string[]): void {
  if (typeof data.name !== "string" || data.name.trim() === "") {
    errors.push("action is missing a non-empty name");
  }
  if (!isRecord(data.runs) || typeof data.runs.using !== "string") {
    errors.push("action is missing 'runs.using'");
  }
}

/** Verify every `${{` expression in a parsed scalar has a matching `}}`. */
function checkExpressions(value: string, path: string, errors: string[]): void {
  let index = 0;
  while (index < value.length) {
    const open = value.indexOf("${{", index);
    if (open === -1) {
      break;
    }
    const close = value.indexOf("}}", open + 3);
    if (close === -1) {
      errors.push(`${path}: unclosed \${{ expression (check for unquoted '#' comments)`);
      break;
    }
    const nextOpen = value.indexOf("${{", open + 3);
    if (nextOpen !== -1 && nextOpen < close) {
      errors.push(`${path}: nested or unclosed \${{ expression before '}}'`);
      break;
    }
    index = close + 2;
  }
}

/** Visit every string scalar in a parsed YAML value with its JSON-like path. */
function walkStrings(
  value: unknown,
  path: string,
  visit: (text: string, path: string) => void,
): void {
  if (typeof value === "string") {
    visit(value, path);
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      walkStrings(value[i], `${path}[${i}]`, visit);
    }
  } else if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      walkStrings(entry, `${path}.${key}`, visit);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

test("repository GitHub Actions workflows and action.yml are valid YAML with closed expressions", () => {
  const workflowDir = join(HERE, ".github/workflows");
  const workflows = readdirSync(workflowDir).filter(
    (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
  );
  assert.ok(workflows.length > 0, "expected at least one workflow in .github/workflows");

  for (const file of workflows) {
    const text = readFileSync(join(workflowDir, file), "utf8");
    assert.deepEqual(validateYaml(text, "workflow"), [], `.github/workflows/${file}`);
  }

  const actionText = readFileSync(join(HERE, "action.yml"), "utf8");
  assert.deepEqual(validateYaml(actionText, "action"), [], "action.yml");
});

test("workflow templates render to valid YAML across option combinations", async () => {
  const npmSetup = await template("npm-setup.yml");
  assert.deepEqual(validateYaml(npmSetup, "steps"), [], "templates/npm-setup.yml");

  const setupActions =
    "\n      # The agents' standing instructions and settings\n" +
    "      - uses: example/instructions@main\n";
  const workflowRun =
    "  # A GitHub Actions CI workflow failed\n" +
    "  workflow_run:\n" +
    '    workflows: ["Checks"]\n' +
    "    types: [completed]\n";

  // GitHub template variants: minimal, full npm + workflow_run + setupActions, and devcontainer
  const githubTemplate = await template("github.yml");
  const githubVariants: Record<string, Record<string, string>> = {
    minimal: {
      runsOn: "ubuntu-latest",
      uses: "KurtPreston/autoreview@main",
      workflowRun: "",
      setup: "",
      setupActions: "",
      devcontainer: "",
      copilotPermission: "  copilot-requests: write\n",
      copilotToken: "${{ secrets.COPILOT_GITHUB_TOKEN || github.token }}",
    },
    full: {
      runsOn: "ubuntu-latest",
      uses: "KurtPreston/autoreview@main",
      workflowRun,
      setup: npmSetup,
      setupActions,
      devcontainer: "",
      copilotPermission: "  copilot-requests: write\n",
      copilotToken: "${{ secrets.COPILOT_GITHUB_TOKEN || github.token }}",
    },
    devcontainer: {
      runsOn: "self-hosted",
      uses: "./.github/actions/autoreview",
      workflowRun,
      setup: "",
      setupActions,
      devcontainer: '          devcontainer: "true"\n',
      copilotPermission: "",
      copilotToken: "${{ secrets.COPILOT_GITHUB_TOKEN }}",
    },
  };
  for (const [name, vars] of Object.entries(githubVariants)) {
    assert.deepEqual(
      validateYaml(fill(githubTemplate, vars), "workflow"),
      [],
      `templates/github.yml (${name})`,
    );
  }

  // Gitea template variants: minimal and full with npm, setupActions, and devcontainer
  const giteaTemplate = await template("gitea.yml");
  const giteaVariants: Record<string, Record<string, string>> = {
    minimal: {
      runsOn: "ubuntu-latest",
      uses: "https://github.com/KurtPreston/autoreview@main",
      setup: "",
      setupActions: "",
      devcontainer: "",
    },
    full: {
      runsOn: "self-hosted",
      uses: "./.gitea/actions/autoreview",
      setup: npmSetup,
      setupActions,
      devcontainer: '          devcontainer: "true"\n',
    },
  };
  for (const [name, vars] of Object.entries(giteaVariants)) {
    assert.deepEqual(
      validateYaml(fill(giteaTemplate, vars), "workflow"),
      [],
      `templates/gitea.yml (${name})`,
    );
  }
});

test("validator catches expressions truncated by YAML comments, syntax errors, duplicate keys, and leftover slots", () => {
  // Unquoted '#' inside an expression starts a YAML comment, truncating the value before '}}'
  const truncated = [
    "name: Autoreview",
    "run-name: ${{ format('Autoreview (dispatch PR #{0})', inputs.pr) }}",
    "on: workflow_dispatch",
    "jobs:",
    "  run:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo ok",
  ].join("\n");
  assert.match(validateYaml(truncated, "workflow").join("\n"), /unclosed \$\{\{ expression/);

  // Duplicate keys and invalid YAML syntax are rejected
  const duplicateKeys = [
    "name: Autoreview",
    "name: Duplicate",
    "on: push",
    "jobs:",
    "  run:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo ok",
  ].join("\n");
  assert.match(validateYaml(duplicateKeys, "workflow").join("\n"), /YAML error:/);

  const badSyntax = "name: Autoreview\non: [\njobs:\n";
  assert.match(validateYaml(badSyntax, "workflow").join("\n"), /YAML error:/);

  // Unexpanded template slots are caught
  const unexpanded = [
    "name: Autoreview",
    "on: push",
    "jobs:",
    "  run:",
    "    runs-on: {{runsOn}}",
    "    steps:",
    "      - run: echo ok",
  ].join("\n");
  assert.match(validateYaml(unexpanded, "workflow").join("\n"), /unexpanded template placeholder/);
});
