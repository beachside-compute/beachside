import { expect, test } from "bun:test";
import { providers, statusMark } from "../../cli/src/official-providers";
import { networkProbeId, networkSampleSchema } from "./network-probe";
import {
  officialSupport,
  providerStatus,
  renderSupportDetails,
  renderSupportMatrix,
  renderSupportOverview,
} from "./support";
import { renderLiveMatrix, parseReport, type QualificationRecord } from "./report";

function record(
  status: QualificationRecord["status"],
  mode: QualificationRecord["mode"] = "live",
): QualificationRecord {
  return {
    schemaVersion: 1,
    provider: "daytona",
    scenario: "build-oci",
    status,
    mode,
    runCleanup: "confirmed",
    sdkCommit: "a".repeat(40),
    harnessCommit: "b".repeat(40),
    sdkVersion: "0.0.0",
    nativeVersion: "fixture 1",
    runtime: "Bun 1.3.14",
    platform: "fixture",
    timestamp: "2026-09-29T00:00:00Z",
    configuration: { imageClass: "oci", network: "blocked-requested", regionClass: "fixture" },
    evidenceRef: "https://github.com/pandemicsyn/beachside/pull/25",
  };
}

function render(records: QualificationRecord[]) {
  return renderSupportMatrix([parseReport({ schemaVersion: 1, records })]);
}

for (const status of ["passed", "failed", "blocked", "not-run"] as const) {
  test(`support and ${status} validation remain separate`, () => {
    expect(render([record(status)])).toContain(
      `Conditional · ${status}${status === "passed" ? " at aaaaaaaa" : ""}`,
    );
  });
}

test("missing, fixture and packed observations never manufacture live passes", () => {
  expect(render([record("passed", "fixture"), record("passed", "packed")])).toContain(
    "Conditional · not-run",
  );
  expect(render([])).toContain("Unsupported · not-run");
});

test("later failure and equal-time failure supersede a prior pass for the same configuration", () => {
  const pass = record("passed");
  expect(render([pass, { ...pass, status: "failed" }])).toContain("Conditional · failed");
  expect(
    render([pass, { ...pass, status: "blocked", timestamp: "2026-09-29T01:00:00Z" }]),
  ).toContain("Conditional · blocked");
});

test("incomplete cleanup cannot produce a successful feature cell", () => {
  expect(render([{ ...record("passed"), runCleanup: "incomplete" }])).toContain(
    "Conditional · blocked",
  );
});

test("feature groups do not combine assertions from different source revisions", () => {
  const base = record("passed");

  // SAFETY: These three literals are maintained execution scenario IDs.
  const records: QualificationRecord[] = ["exec-argv", "exec-shell", "exec-nonzero"].map(
    (scenario, index) => ({
      ...base,
      scenario: scenario as QualificationRecord["scenario"],
      sdkCommit: String(index + 1).repeat(40),
    }),
  );

  expect(render(records)).toContain("Supported · not-run");
});

test("external declared metadata renders with the same feature groups and report schema", () => {
  const metadata = { ...officialSupport[0]!, id: "external.fixture", name: "External fixture" };

  const html = renderSupportMatrix(
    [
      parseReport({
        schemaVersion: 1,
        records: [{ ...record("passed"), provider: "external.fixture" }],
      }),
    ],
    [metadata],
  );

  expect(html).toContain("External fixture");
  expect(
    renderLiveMatrix([
      parseReport({
        schemaVersion: 1,
        records: [{ ...record("passed"), provider: "external.fixture" }],
      }),
    ]),
  ).toContain("## external.fixture");
  expect(html).toContain("Conditional · passed at aaaaaaaa");
});

test("historical unknown custody and later no-effect denial remain distinct evidence", () => {
  const report = parseReport({
    schemaVersion: 1,
    records: [],
    historicalEvidence: [
      {
        provider: "e2b",
        scenario: "volume-crud",
        sourceRevision: "5db0558",
        status: "failed",
        cleanup: "incomplete",
        configuration: "Unacknowledged native create",
        attribution: "No inventory match does not prove no effect",
        evidenceRef: "https://github.com/pandemicsyn/beachside/pull/25",
      },
      {
        provider: "e2b",
        scenario: "volume-crud",
        sourceRevision: "working-tree-before-dfc34b6",
        status: "blocked",
        cleanup: "not-required",
        configuration: "Native 403",
        attribution: "Separate no-effect rejection",
        evidenceRef: "https://github.com/pandemicsyn/beachside/pull/25",
      },
    ],
  });

  expect(report.historicalEvidence).toHaveLength(2);
  expect(renderSupportMatrix([report])).toContain(
    "Unsupported · blocked at working-tree-before-dfc34b6",
  );
});

test("paired network results aggregate across their deliberately different requested policies", () => {
  const sample = (phase: "before" | "blocked" | "after") =>
    networkSampleSchema.parse({
      phase,
      attempts: (["hostname", "ipv4"] as const).map((target) =>
        phase === "blocked"
          ? { target, connected: false, error: "timeout" as const }
          : { target, connected: true },
      ),
    });

  const base = record("passed");

  const records: QualificationRecord[] = (["network-internet", "network-blocked"] as const).map(
    (scenario) => ({
      ...base,
      scenario,
      configuration: {
        ...base.configuration,
        imageClass: "prepared",
        network: scenario === "network-internet" ? "internet-requested" : "blocked-requested",
        networkProbe: networkProbeId,
      },
      networkEvidence: {
        probe: networkProbeId,
        samples: [sample("before"), sample("blocked"), sample("after")],
      },
    }),
  );

  expect(render(records)).toContain("Conditional · passed at aaaaaaaa");
  expect(
    render([records[0]!, { ...records[1]!, status: "failed", timestamp: "2026-09-29T01:00:00Z" }]),
  ).toContain("Conditional · failed");
});

for (const [workflow, feature, operations] of [
  [
    "sandbox-lifecycle",
    "lifecycle",
    ["connect", "create-prepared", "inspect", "inventory", "destroy", "confirm-cleanup", "close"],
  ],
  ["execution", "execution", ["exec-argv", "exec-shell", "exec-nonzero"]],
  ["files", "files", ["file-binary", "file-overwrite", "file-no-clobber"]],
  ["network-controls", "network", ["network-internet", "network-blocked"]],
] as const) {
  test(`${workflow} result supersedes legacy feature evidence without relabeling individual operations`, () => {
    const legacy: QualificationRecord[] = operations.map((scenario) => ({
      ...record("passed"),
      scenario,
      runner: { name: "bun:test", format: "junit", testName: scenario },
    }));

    const failed: QualificationRecord = {
      ...record("failed"),
      scenario: workflow,
      timestamp: "2026-09-30T00:00:00Z",
      runner: { name: "bun:test", format: "junit", testName: workflow },
    };

    const report = parseReport({ schemaVersion: 1, records: [...legacy, failed] });
    expect(renderSupportMatrix([report])).toContain(`· failed](#daytona-${feature})`);
    expect(
      report.records
        .filter((item) => item.scenario !== workflow)
        .every((item) => item.status === "passed"),
    ).toBe(true);
    const details = renderLiveMatrix([report]);

    for (const operation of operations) expect(details).toContain(operation);
    expect(details).toContain(`${workflow}`);
    expect(
      render([
        ...legacy,
        failed,
        { ...failed, status: "passed", timestamp: "2026-09-30T01:00:00Z" },
      ]),
    ).toContain(`· passed at aaaaaaaa](#daytona-${feature})`);
    expect(render([{ ...failed, status: "passed", mode: "fixture" }])).toContain(
      `· not-run](#daytona-${feature})`,
    );
    expect(() =>
      parseReport({ schemaVersion: 1, records: [{ ...failed, runner: undefined }] }),
    ).toThrow("Grouped workflow outcomes require a Bun testcase");
  });
}

test("captured execution never qualifies streaming, and streaming evidence has its own cell", () => {
  const captured: QualificationRecord = {
    ...record("passed"),
    provider: "e2b",
    configuration: {
      ...record("passed").configuration,
      templateClass: "borrowed-template",
      authorityClass: "api-key",
    },
    scenario: "execution",
    runner: { name: "bun:test", format: "junit", testName: "execution" },
  };

  expect(render([captured])).toContain("Supported · passed at aaaaaaaa](#e2b-execution)");
  expect(render([captured])).toContain("Conditional · not-run](#e2b-streaming)");
  expect(render([captured])).toContain("Conditional · not-run](#e2b-finiteStdin)");
  expect(render([captured])).toContain("Conditional · not-run](#daytona-finiteStdin)");
  expect(render([captured])).toContain("Conditional · not-run](#daytona-streaming)");

  const streaming: QualificationRecord = {
    ...captured,
    scenario: "execution-streaming",
    runner: { name: "bun:test", format: "junit", testName: "execution-streaming" },
  };

  expect(render([streaming])).toContain("Conditional · passed at aaaaaaaa](#e2b-streaming)");
  expect(render([{ ...streaming, mode: "packed" }])).toContain(
    "Conditional · not-run](#e2b-streaming)",
  );
  expect(render([{ ...streaming, status: "failed" }])).toContain(
    "Conditional · failed](#e2b-streaming)",
  );
  expect(() => render([{ ...streaming, runCleanup: "incomplete" }])).toThrow(
    "Bun passes require confirmed test-owned cleanup",
  );

  const stdin: QualificationRecord = {
    ...captured,
    scenario: "execution-stdin",
    runner: { name: "bun:test", format: "junit", testName: "execution-stdin" },
  };

  expect(render([stdin])).toContain("Conditional · passed at aaaaaaaa](#e2b-finiteStdin)");
  expect(render([{ ...stdin, mode: "packed" }])).toContain(
    "Conditional · not-run](#e2b-finiteStdin)",
  );
});

function overview(records: QualificationRecord[]) {
  return renderSupportOverview([parseReport({ schemaVersion: 1, records })]);
}

const ociCell = (text: string) => `| Build images | ${text} |`;

test("overview cells report live results only, never fixture or packed passes", () => {
  const compact = (page: string) => page.replace(/ +\|/g, " |").replace(/\| +/g, "| ");

  expect(compact(overview([record("passed")]))).toContain(ociCell("Tested live"));
  expect(compact(overview([record("passed"), { ...record("failed") }]))).toContain(
    ociCell("**Failed live test**"),
  );
  expect(compact(overview([record("passed", "fixture"), record("passed", "packed")]))).toContain(
    ociCell("Not tested live"),
  );
  expect(compact(overview([{ ...record("passed"), runCleanup: "incomplete" }]))).toContain(
    ociCell("Live test blocked"),
  );
  expect(compact(overview([]))).toContain("| Mount volumes | Not tested live | Not supported |");
});

test("overview provider rows count live-passed features and mark experimental providers", () => {
  const page = overview([record("passed")]);
  const row = (name: string) => page.split("\n").find((line) => line.includes(`[${name}](`))!;

  expect(row("Daytona")).toMatch(/Supported +\| 1 feature, last run September 29, 2026/);
  expect(row("E2B")).toMatch(/Supported +\| None yet/);
  expect(row("Boat")).toMatch(/Experimental +\| None yet/);
  expect(row("Upstash Box")).toMatch(/Supported +\| None yet/);
  const liveFeatureHeader = page.split("\n").find((line) => line.startsWith("| Feature "));
  expect(liveFeatureHeader).toBeDefined();
  expect(liveFeatureHeader).toContain("Upstash Box");
  expect(
    providerStatus.filter((status) => !status.experimental).map((status) => status.id),
  ).toEqual(["boxd", "freestyle", "daytona", "e2b", "archil", "upstash-box", "render"]);
});

test("CLI provider marks follow providerStatus", () => {
  expect(providers.map((provider) => provider.id).sort()).toEqual(
    providerStatus.map((status) => status.id).sort(),
  );

  for (const status of providerStatus) {
    const provider = providers.find((item) => item.id === status.id);

    let expected = "";

    if (status.experimental) expected = "experimental";

    if (status.experimental && /winding down/i.test(status.note))
      expected = "experimental; winding down";

    expect(provider).toBeDefined();
    expect(statusMark(provider!)).toBe(expected);
  }
});

test("official declarations and caveats move to the evidence page with stable anchors", () => {
  const details = renderSupportDetails([
    parseReport({ schemaVersion: 1, records: [record("passed")] }),
  ]);

  expect(details).toContain("[Conditional · passed at aaaaaaaa](#daytona-oci)");
  expect(details).toContain('<a id="daytona-oci"></a>');
  expect(details).toContain("### Daytona caveats");
  expect(details).toContain("[Supported · not-run](#upstash-box-execution)");
  expect(details).toContain("### Upstash Box caveats");
  expect(details).not.toContain("---\ntitle:");
});
