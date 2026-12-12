// Load measurement of the alert sampler (P3): one round over 1, 10 and 100
// fake agent devices that each answer after 2 s, with the global concurrency
// limit of 16. A round of 100 devices must finish well under the 60 s
// sampling interval: plain (health only), the normal rounds (each also reads
// the services, containers and zombies of the fifth of the devices whose turn
// it is) and the worst case of all 5-minute checks at once (forced).
// No database and no network: fake deps only.
//
// Run: node --import tsx test/alert-sampler-load.mjs
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
const { sampleRound, newSamplerState } = await import("../src/alert-sampler.ts");

const LATENCY_MS = Number(process.env.FAKE_AGENT_LATENCY_MS || 2000);
const CONCURRENCY = 16;

function deps(count) {
  const org = "00000000-0000-4000-8000-00000000000a";
  const devices = Array.from({ length: count }, (_, i) => ({
    id: `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`, organization_id: org, name: `load-${i}`,
    platform: "linux", agent_version: "1.0.1", capabilities: [], root_capable: false, last_seen_at: null,
  }));
  let calls = 0, active = 0, peak = 0, samples = 0;
  const answer = {
    health_snapshot: { cpu: { usagePercent: 12 }, memory: { usedPercent: 40 }, disks: [{ mount: "/", totalBytes: 100e9, usedPercent: 55 }] },
    service_list: { items: [{ unit: "ok.service", activeState: "active" }] },
    docker_containers_list: { dockerInstalled: true, daemons: [{ daemon: "system", error: "", containers: [] }] },
    server_overview: { zombies: 0 },
  };
  return {
    stats: () => ({ calls, peak, samples }),
    deps: {
      lock: async () => ({ release: async () => {} }),
      devices: async () => devices,
      sshTargets: async () => [],
      online: async (ids) => new Set(ids),
      agentRequest: async (_id, action) => {
        calls++; active++; peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        active--;
        return answer[action.kind];
      },
      sshCall: async () => ({ ok: false, error: "none" }),
      store: {
        lastOnline: async () => [], overrides: async () => [], openEvents: async () => [],
        insertSamples: async (rows) => { samples += rows.length; },
        open: async () => null, resolve: async () => null,
      },
      now: () => Date.now(),
      log: () => {},
      concurrency: CONCURRENCY,
    },
  };
}

const results = [];
const rounds = { plain: { deep: false }, normal: {}, "all-deep": { deep: true } };
for (const count of [1, 10, 100]) {
  for (const [label, options] of Object.entries(rounds)) {
    const f = deps(count);
    const state = newSamplerState();
    // "normal": the slowest of five consecutive rounds (one turn each).
    let ms = 0, samples = 0;
    for (let i = 0; i < (label === "normal" ? 5 : 1); i++) {
      const started = Date.now();
      const round = await sampleRound(f.deps, state, options);
      ms = Math.max(ms, Date.now() - started);
      assert.equal(round.skipped, false);
      samples += count;
    }
    const s = f.stats();
    assert.equal(s.samples, samples, "one sample per device per round");
    assert.ok(s.peak <= CONCURRENCY, `concurrency ${s.peak} > ${CONCURRENCY}`);
    results.push({ devices: count, label, ms });
    console.log(`alert-sampler-load: ${String(count).padStart(3)} device(s), ${label.padEnd(8)} round: ` +
      `${(ms / 1000).toFixed(1)} s${label === "normal" ? " (slowest of 5)" : ""}, ${s.calls} agent calls, peak ${s.peak} at once ` +
      `(latency ${LATENCY_MS} ms, limit ${CONCURRENCY})`);
  }
}
const at100 = (label) => results.find((r) => r.devices === 100 && r.label === label).ms;
assert.ok(at100("plain") < 30_000, `a plain round of 100 devices took ${at100("plain")} ms (must be well under 60 s)`);
assert.ok(at100("normal") < 30_000, `a normal round of 100 devices took ${at100("normal")} ms (must be well under 60 s)`);
assert.ok(at100("all-deep") < 60_000, `all 5-minute checks of 100 devices at once took ${at100("all-deep")} ms`);
console.log("alert-sampler-load: ok");
