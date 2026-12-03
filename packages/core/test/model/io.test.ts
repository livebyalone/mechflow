import { describe, expect, it } from "vitest";
import { parseModelYaml, serializeModelYaml } from "../../src/model/io.js";

const YAML = `
version: 1
name: M
description: A minimal model.
properties:
  - id: temp
    kind: number
    description: Temperature.
subsystems:
  - id: s
    name: System
    role: core
    tier: core
nodes:
  - id: fire
    kind: mechanic
    name: Fire
    subsystem: s
    position:
      x: 10
      y: 20
    reads: []
    writes:
      - temp
edges: []
noInteraction: []
invariants: []
`;

describe("parseModelYaml", () => {
  it("parses a valid model", () => {
    const r = parseModelYaml(YAML);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.model.name).toBe("M");
      expect(r.model.nodes[0]?.kind).toBe("mechanic");
    }
  });

  it("reports a YAML syntax error", () => {
    const r = parseModelYaml("version: 1\n name: [bad");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected parse error");
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors[0]?.message.length).toBeGreaterThan(0);
  });

  it("round-trips: serialize then parse yields an identical model", () => {
    const parsed = parseModelYaml(YAML);
    if (!parsed.ok) throw new Error("parse failed");
    const reparsed = parseModelYaml(serializeModelYaml(parsed.model));
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) expect(reparsed.model).toEqual(parsed.model);
  });

  it("drops unknown fields only from the structured v1 representation", () => {
    const text = YAML.replace("    writes:", "    x-editor-marker: preserve outside Model\n    writes:") +
      "x-experiment: external metadata\n";
    const parsed = parseModelYaml(text);
    if (!parsed.ok) throw new Error("parse failed");
    expect(parsed.model).not.toHaveProperty("x-experiment");
    expect(parsed.model.nodes[0]).not.toHaveProperty("x-editor-marker");
    const serialized = serializeModelYaml(parsed.model);
    expect(serialized).not.toMatch(/x-experiment|x-editor-marker/);
    expect(parseModelYaml(serialized)).toEqual(parsed);
  });

  it("rejects a future version instead of interpreting its fields as v1", () => {
    const future = YAML.replace("version: 1", "version: 2") + "future-metadata: retain outside Core\n";
    const parsed = parseModelYaml(future);
    expect(parsed).toMatchObject({ ok: false, errors: [{ path: "version" }] });
    expect(parsed).not.toHaveProperty("model");
  });

  it("serializes with a stable key order", () => {
    const out = serializeModelYaml(parseModelYaml(YAML).model);
    const order = [
      "version",
      "name",
      "description",
      "properties",
      "subsystems",
      "nodes",
      "edges",
    ];
    const positions = order.map((k) => out.indexOf(`${k}:`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("omits empty noInteraction and invariants arrays", () => {
    const out = serializeModelYaml(parseModelYaml(YAML).model);
    expect(out).not.toContain("noInteraction:");
    expect(out).not.toContain("invariants:");
  });
});
