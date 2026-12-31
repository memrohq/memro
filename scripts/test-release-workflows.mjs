// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";

const read = name => fs.readFileSync(new URL("../.github/workflows/" + name + ".yml", import.meta.url), "utf8");
const blood = read("blood-release");
const release = read("release");
const block = (yaml, step) => {
  const body = yaml.split("- name: " + step + "\n")[1]?.split("run: |\n")[1];
  assert.ok(body, step);
  return body.match(/^(?:          .*\n?)+/)[0].replace(/^          /gm, "");
};

// Only node and jq are on PATH. No git, gh, real npm, credentials or registry.
function runner(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-test-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.symlinkSync(process.execPath, path.join(cwd, "node"));
  fs.symlinkSync(execFileSync("which", ["jq"], {encoding:"utf8"}).trim(), path.join(cwd, "jq"));
  for (const [dir, name] of [["sdk/js", "@memro/sdk"], ["cli", "memro-cli"]]) {
    fs.mkdirSync(path.join(cwd, dir), { recursive: true });
    fs.writeFileSync(path.join(cwd, dir, "package.json"), JSON.stringify({name, version:"1.0.0"}));
  }
  return (script, env) => spawnSync("/bin/bash", ["-c", script], {
    cwd, encoding: "utf8", env: { HOME: cwd, PATH: cwd, ...env },
  });
}

test("Blood compares only the complete pinned tag before any download", t => {
  assert.match(blood, /github.ref == 'refs\/heads\/main' && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner\n    environment: blood-release/);
  const run = runner(t);
  const check = block(blood, "Fetch the exact approved bundle without rebuilding").split('run=$(jq')[0];
  assert.ok(check.includes("Expected approval value"));
  const tag = "memro-blood-v0.1.0";
  const probe = (APPROVE, pin = tag) => run(check.replace("pins=cli/src/blood-release.json", 'pins=fixture.json\nprintf %s "$PIN" > "$pins"'), {
    APPROVE, PIN: JSON.stringify({tag:pin}),
  });
  for (const input of [tag, "  " + tag + ",\r\n", tag + ". ", "\t" + tag + " "]) {
    assert.equal(probe(input).status, 0, input);
  }
  for (const input of ["", "other", tag + "0", tag + "-rc1", tag + "\n" + tag, tag + ";echo nope"]) {
    const result = probe(input);
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes("Expected approval value " + tag));
  }
  assert.equal(probe("broken", "broken").status, 1);
});

test("npm step uses OIDC only, skips existing versions and propagates failure per package", t => {
  const run = runner(t);
  const job = release.split("  publish-npm:")[1];
  assert.match(job, /needs: verify/);
  assert.match(job, /id-token: write/);
  assert.doesNotMatch(job, /registry-url:\s/);
  const script = `npm() {
    case "$1" in
      --version) echo "$VERSION" ;;
      view) if [[ "$2" == "$UNREADABLE" ]]; then echo '{}'; elif [[ "$2" == "$EXISTING" ]]; then echo '["1.0.0"]'; else echo '["0.9.0"]'; fi ;;
      test) [[ "$PWD" != */"$BROKEN" ]] ;;
      publish)
        [[ "$*" == "publish --access public --provenance" ]] || return 1
        [[ -z "\${NODE_AUTH_TOKEN:-}\${NPM_TOKEN:-}\${NPM_ID_TOKEN:-}" && "$NPM_CONFIG_USERCONFIG" == /dev/null ]] || return 1
        echo "simulated $PWD"
        [[ "$PWD" != */"$DENIED" ]] ;;
      *) return 1 ;;
    esac
  }
  ` + block(release, "Publish @memro/sdk and memro-cli");
  const probe = env => run(script, { GITHUB_REPOSITORY: "memrohq/memro", VERSION: "11.5.1",
    ACTIONS_ID_TOKEN_REQUEST_URL: "stub", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "stub",
    NODE_AUTH_TOKEN: "placeholder", NPM_TOKEN: "placeholder", NPM_ID_TOKEN: "placeholder",
    EXISTING: "", UNREADABLE: "", BROKEN: "-", DENIED: "-", ...env });
  const good = probe({EXISTING:"@memro/sdk"});
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /simulated .*\/cli/);
  assert.doesNotMatch(good.stdout, /simulated .*\/sdk/);
  for (const options of [{ACTIONS_ID_TOKEN_REQUEST_TOKEN:""}, {VERSION:"11.5.0"}]) {
    const r = probe(options);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout, /simulated/);
  }
  const failed = probe({DENIED:"js"});
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /trusted publisher.*release.yml/);
  assert.match(failed.stdout, /simulated .*\/cli/);
  const missing = probe({UNREADABLE:"memro-cli"});
  assert.equal(missing.status, 1);
  assert.doesNotMatch(missing.stdout, /simulated .*\/cli/);
  const broken = probe({BROKEN:"cli"});
  assert.equal(broken.status, 1);
  assert.doesNotMatch(broken.stdout, /simulated .*\/cli/);
});
