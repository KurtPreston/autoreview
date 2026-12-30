import "./scratch.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseDocument } from "yaml";
import { template } from "../src/add/files.ts";
import { renderGiteaWorkflow } from "../src/add/gitea.ts";
import { renderGitHubWorkflow } from "../src/add/github.ts";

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

    // Scan to the closing `}}`, ignoring delimiters inside single-quoted expression strings
    let i = open + 3;
    let inString = false;
    let closed = false;
    while (i < value.length) {
      if (inString) {
        if (value[i] === "'") {
          // Actions escapes a literal apostrophe inside a string by doubling it
          if (value[i + 1] === "'") {
            i += 2;
            continue;
          }
          inString = false;
        }
        i += 1;
        continue;
      }
      if (value[i] === "'") {
        inString = true;
        i += 1;
      } else if (value.startsWith("}}", i)) {
        index = i + 2;
        closed = true;
        break;
      } else if (value.startsWith("${{", i)) {
        errors.push(`${path}: nested or unclosed \${{ expression before '}}'`);
        return;
      } else {
        i += 1;
      }
    }
    if (!closed) {
      errors.push(`${path}: unclosed \${{ expression (check for unquoted '#' comments)`);
      return;
    }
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

test("repository workflows and action.yml are valid YAML with closed expressions", () => {
  for (const dir of [".github/workflows", ".gitea/workflows"]) {
    const workflowDir = join(HERE, dir);
    const workflows = readdirSync(workflowDir).filter(
      (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
    );
    assert.ok(workflows.length > 0, `expected at least one workflow in ${dir}`);

    for (const file of workflows) {
      const text = readFileSync(join(workflowDir, file), "utf8");
      assert.deepEqual(validateYaml(text, "workflow"), [], `${dir}/${file}`);
    }
  }

  const actionText = readFileSync(join(HERE, "action.yml"), "utf8");
  assert.deepEqual(validateYaml(actionText, "action"), [], "action.yml");

  // Both this repository's workflow and the GitHub template must declare workflow_dispatch.inputs.reason
  const selfWorkflow = parseDocument(
    readFileSync(join(HERE, ".github/workflows/autoreview.yml"), "utf8"),
  ).toJS() as { on?: { workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> } } };
  assert.equal(selfWorkflow.on?.workflow_dispatch?.inputs?.reason?.type, "string");
  assert.equal(selfWorkflow.on?.workflow_dispatch?.inputs?.reason?.required, false);
});

test("workflow templates render to valid YAML across option combinations", async () => {
  const npmSetup = await template("npm-setup.yml");
  assert.deepEqual(validateYaml(npmSetup, "steps"), [], "templates/npm-setup.yml");

  const nonNpmRepo = mkdtempSync(join(tmpdir(), "autoreview-workflows-"));
  const npmRepo = mkdtempSync(join(tmpdir(), "autoreview-workflows-"));
  writeFileSync(join(npmRepo, "package-lock.json"), "{}\n");

  const githubVariants = [
    [
      "minimal",
      await renderGitHubWorkflow(
        { repo: nonNpmRepo, runsOn: "ubuntu-latest" },
        "KurtPreston/autoreview@main",
        [],
      ),
    ],
    [
      "full",
      await renderGitHubWorkflow(
        {
          repo: npmRepo,
          runsOn: "ubuntu-latest",
          setupActions: ["example/instructions@main", "example/tools@v2"],
        },
        "KurtPreston/autoreview@main",
        ["Checks", ".github/workflows/lint.yml"],
      ),
    ],
    [
      "devcontainer",
      await renderGitHubWorkflow(
        {
          repo: npmRepo,
          runsOn: "self-hosted",
          setupActions: ["example/instructions@main"],
          devcontainer: true,
        },
        "./.github/actions/autoreview",
        ["Checks"],
      ),
    ],
  ] as const;
  for (const [name, rendered] of githubVariants) {
    assert.deepEqual(validateYaml(rendered, "workflow"), [], `templates/github.yml (${name})`);
    const parsed = parseDocument(rendered).toJS() as {
      on?: { workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> } };
    };
    assert.equal(parsed.on?.workflow_dispatch?.inputs?.reason?.type, "string", name);
    assert.equal(parsed.on?.workflow_dispatch?.inputs?.reason?.required, false, name);
  }

  const giteaVariants = [
    [
      "minimal",
      await renderGiteaWorkflow(
        { repo: nonNpmRepo, runsOn: "ubuntu-latest" },
        "https://github.com/KurtPreston/autoreview@main",
      ),
    ],
    [
      "npm",
      await renderGiteaWorkflow(
        {
          repo: npmRepo,
          runsOn: "ubuntu-latest",
          setupActions: ["example/instructions@main", "example/tools@v2"],
        },
        "https://github.com/KurtPreston/autoreview@main",
      ),
    ],
    [
      "devcontainer",
      await renderGiteaWorkflow(
        {
          repo: npmRepo,
          runsOn: "self-hosted",
          setupActions: ["example/instructions@main"],
          devcontainer: true,
        },
        "./.gitea/actions/autoreview",
      ),
    ],
  ] as const;
  for (const [name, rendered] of giteaVariants) {
    assert.deepEqual(validateYaml(rendered, "workflow"), [], `templates/gitea.yml (${name})`);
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

  // Literal '}}' inside a single-quoted expression string does not close '${{' (even with doubled apostrophes)
  const truncatedWithLiteralBraces = [
    "name: Autoreview",
    "run-name: ${{ format('it''s {{ {0} }} PR #{1}', github.ref_name, inputs.pr) }}",
    "on: workflow_dispatch",
    "jobs:",
    "  run:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo ok",
  ].join("\n");
  assert.match(
    validateYaml(truncatedWithLiteralBraces, "workflow").join("\n"),
    /unclosed \$\{\{ expression/,
  );

  // Properly YAML-quoted expressions with literal '}}', doubled apostrophes, and empty strings pass
  const quotedWithLiteralBraces = [
    "name: Autoreview",
    "run-name: \"${{ format('it''s {{ {0} }} PR #{1}', github.ref_name, inputs.pr || '') }}\"",
    "on: workflow_dispatch",
    "jobs:",
    "  run:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo \"${{ inputs.x || ''}}\"",
  ].join("\n");
  assert.deepEqual(validateYaml(quotedWithLiteralBraces, "workflow"), []);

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
