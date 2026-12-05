import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// MR-09 / MSAG-18 (static part): the demo device container is locked down
// and carries no secrets. The network part is checked on the server
// (deploy/demo-device/README.md, step 5).
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../deploy/demo-device");
const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");

test("MSAG-18 the demo container runs read-only, without capabilities, as a non-root user", () => {
  const compose = read("docker-compose.yml");
  for (const rule of [/read_only: true/, /cap_drop: \[ALL\]/, /no-new-privileges:true/, /pids_limit: \d+/, /mem_limit: \d+m/, /enable_icc: "false"/]) {
    assert.match(compose, rule);
  }
  assert.doesNotMatch(compose, /privileged|network_mode: host|docker\.sock|ports:/);
  assert.match(read("Dockerfile"), /^USER demo$/m);
});

test("MSAG-18 the demo device has no secrets, root off and resets its data", () => {
  const compose = read("docker-compose.yml");
  const env = compose.slice(compose.indexOf("environment:"), compose.indexOf("volumes:"));
  assert.doesNotMatch(env, /(TOKEN|SECRET|PASSWORD|API_KEY)\s*:/i);
  const entry = read("entrypoint.sh");
  assert.match(entry, /--allow-root off/);
  assert.match(entry, /--redact-output on/);
  assert.match(entry, /--allowed-root "\$DATA"/);
  assert.match(entry, /find "\$DATA" -mindepth 1 -delete/);
  assert.match(entry, /exec timeout/);
  const seed = fs.readdirSync(path.join(dir, "seed"), { recursive: true }).map(String);
  for (const file of seed.filter((f) => fs.statSync(path.join(dir, "seed", f)).isFile())) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "seed", file), "utf8"), /(password|secret|token|api[_-]?key)\s*[:=]/i, file);
  }
});

test("MSAG-18 the host firewall refuses private, loopback, link-local and metadata addresses", () => {
  const fw = read("firewall.sh");
  for (const net of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "127.0.0.0/8", "100.64.0.0/10"]) {
    assert.ok(fw.includes(net), net);
  }
  assert.match(fw, /DOCKER-USER/);
  assert.match(fw, /INPUT -i "\$BRIDGE" -j DROP/);
  assert.match(fw, /--dports 80,443 -j RETURN/, "public egress is web only");
  assert.match(fw, /iptables -A "\$CHAIN" -j REJECT\s*$/m, "everything else is refused");
});
