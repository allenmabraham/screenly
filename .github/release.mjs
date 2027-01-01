import { appendFileSync, readFileSync } from "node:fs";

function fail(message) {
  console.error(`::error::${message}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Release not published\n\n${message}\n`);
  }
  process.exit(1);
}

function serverOrigin() {
  const value = process.env.SCREENLY_SERVER_URL ?? "";
  // Check the raw input too: URL normalizes credentials, dot segments and empty ?/#.
  const origin = /^https:\/\/(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[a-f0-9:.]+\])(?::\d+)?\/?$/i;
  if (!origin.test(value) || !URL.canParse(value)) {
    fail("SCREENLY_SERVER_URL must be an HTTPS origin without credentials, path, query or fragment.");
  }
  return new URL(value).origin;
}

const platform = process.argv[2];
if (platform === "check-server") {
  console.log(serverOrigin());
  process.exit(0);
}
if (platform !== "desktop" && platform !== "macos") fail("Unknown release platform.");

const { GITHUB_REF: ref, GITHUB_EVENT_NAME: event, DISPATCH_VERSION } = process.env;
const tagPrefix = platform === "desktop" ? "refs/tags/desktop-internal-v" : "refs/tags/internal-v";
const internal = event === "push" && ref?.startsWith(tagPrefix);
const publish = (event === "push" || event === "workflow_dispatch") && ref === "refs/heads/main";
if (!publish && !internal && event !== "pull_request") {
  fail("Publish only from main. Use an internal tag for a verification build.");
}

let version;
if (internal) {
  version = ref.slice(tagPrefix.length);
} else if (event === "workflow_dispatch") {
  version = DISPATCH_VERSION;
} else if (platform === "desktop") {
  version = JSON.parse(readFileSync("apps/desktop/package.json", "utf8")).version;
} else {
  version = readFileSync("apps/mac/project.yml", "utf8").match(/MARKETING_VERSION:\s*"([^"]+)"/)?.[1];
}
if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  fail("Invalid release version.");
}
const server = publish ? serverOrigin() : "";
if (!publish) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### Verification build only — not published\n");
}
appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\npublish=${publish}\nserver=${server}\n`);
