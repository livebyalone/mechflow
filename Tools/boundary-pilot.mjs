// Purpose: compare endpoint and interior settings on one public economics fixture.
// Usage: node Tools/boundary-pilot.mjs --engine-commit <full SHA>
// 2026-12-04; Node 22+ and built workspace; see docs/boundary-pilot.md.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { fileURLToPath } from "node:url";
import { boundarySweep, parseModelYaml, simulate } from "../packages/core/dist/index.js";
import { resolveModelPath } from "../packages/files/dist/index.js";
import { engineRevision, runExperiment } from "../packages/mcp/dist/experiment.js";

const root = fileURLToPath(new URL("../fixtures/examples/", import.meta.url));
const path = "boundary.yaml";
const calibration = { initialArmy: 40, steps: 12, seed: 42 };
const holdout = { initialArmy: 60, steps: 8, seed: 314 };
const objective = { metric: "absolute-final-army-error", growthPerStep: 4, tolerance: 0 };
const endpointRuns = 7;
const interior = [3, 4].flatMap((recruits) => [3, 4].map((training) => ({ recruits, training })));

async function readReviewedModel(manifest) {
  const entry = resolveModelPath(root, path);
  if (entry?.kind !== "file") throw new Error("fixture is no longer readable");
  const chunks = [];
  try {
    // Read at most the reviewed byte count plus one to detect extra bytes.
    for await (const chunk of createReadStream(entry.absolute, { end: manifest.inputBytes }))
      chunks.push(chunk);
  } catch {
    throw new Error("fixture is no longer readable");
  }
  const bytes = Buffer.concat(chunks);
  if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== manifest.inputDigest) {
    throw new Error("fixture bytes no longer match the T22 receipt");
  }
  const parsed = parseModelYaml(bytes.toString("utf8"));
  if (!parsed.ok || parsed.model.endConditions?.length) {
    throw new Error("pilot requires a valid fixture with no early end conditions");
  }
  return parsed.model;
}

function targetOf({ initialArmy, steps }) {
  return initialArmy + steps * objective.growthPerStep;
}

function score(parameters, finalArmy, scenario) {
  if (!Number.isSafeInteger(finalArmy))
    throw new Error("candidate did not produce a whole final stock");
  return { parameters, finalArmy, error: Math.abs(finalArmy - targetOf(scenario)) };
}

function runCandidate(model, parameters, scenario) {
  const { seed, steps, initialArmy } = scenario;
  const run = simulate(model, {
    seed,
    steps,
    parameters,
    overrides: { "nodes.army.start": initialArmy },
  });
  if (!run.ok || run.trace.end?.reason !== "steps" || run.trace.steps.length !== steps) {
    throw new Error("candidate did not complete the requested steps");
  }
  return score(parameters, run.trace.steps.at(-1).amounts.army, scenario);
}

function select(settings) {
  // Keep the first setting if the exact integer errors tie.
  return settings.reduce((best, row) => (row.error < best.error ? row : best));
}

async function compare(commit) {
  // One source replay, seven endpoint settings, four interior settings, then
  // exactly two held-out runs. Reserve before any simulation, including T22.
  const calibrationRuns = 1 + endpointRuns + interior.length;
  const holdoutRuns = 2;
  const budget = {
    runs: { reserved: calibrationRuns + holdoutRuns, limit: 14 },
    engineSteps: {
      reserved: calibrationRuns * calibration.steps + holdoutRuns * holdout.steps,
      limit: 160,
    },
  };
  if (Object.values(budget).some(({ reserved, limit }) => reserved > limit)) {
    throw new Error("pilot plan exceeds its run or step budget");
  }

  const { seed, steps } = calibration;
  const { manifest, result } = await runExperiment(root, path, { seed, steps, runs: 1 }, commit);
  if (manifest.resultKind !== "completed" || result?.mode !== "monteCarlo") {
    throw new Error(`T22 base run stopped: ${manifest.endReason}`);
  }
  const { batch } = result;
  if (
    batch.runs[0]?.end.reason !== "steps" ||
    batch.runs[0].stepsRun !== steps ||
    batch.pools.army?.[0]?.mean !== calibration.initialArmy
  ) {
    throw new Error("T22 base run did not match the calibration scenario");
  }
  const model = await readReviewedModel(manifest);
  const sweep = boundarySweep(model, {
    objective: { id: "pilot-final-army", expr: "army", measure: "final", sense: "max" },
    seed,
    steps,
    runs: 1,
    maxEvaluations: endpointRuns,
  });
  if (
    !sweep.ok ||
    sweep.result.truncated ||
    sweep.result.evaluationsUsed !== endpointRuns ||
    sweep.result.report.strategy !== null
  ) {
    throw new Error("the expected endpoint sweep did not complete");
  }
  const defaults = Object.fromEntries(model.parameters.map(({ id, value }) => [id, value]));
  const boundarySettings = sweep.result.report.settings.map(
    ({ label, parameters, score: finalArmy }) => ({
      label,
      ...score({ ...defaults, ...parameters }, finalArmy, calibration),
    }),
  );
  if (boundarySettings[0].finalArmy !== batch.finals.army?.mean) {
    throw new Error("endpoint defaults did not reproduce the T22 final stock");
  }
  const sharedSeed = { ...calibration, seed: batch.runs[0].seed };
  const interiorSettings = interior.map((parameters) =>
    runCandidate(model, parameters, sharedSeed),
  );
  const boundary = select(boundarySettings);
  const selectedInterior = select(interiorSettings);

  return {
    pilotVersion: 1,
    source: { ...manifest, resultRef: null },
    objective,
    budget,
    calibration: {
      ...sharedSeed,
      targetArmy: targetOf(calibration),
      boundary: { settings: boundarySettings, selected: boundary },
      interior: { settings: interiorSettings, selected: selectedInterior },
    },
    holdout: {
      ...holdout,
      targetArmy: targetOf(holdout),
      boundary: runCandidate(model, boundary.parameters, holdout),
      interior: runCandidate(model, selectedInterior.parameters, holdout),
    },
  };
}

const [flag, value, ...extra] = process.argv.slice(2);
const commit = engineRevision(value);
if (flag !== "--engine-commit" || !commit || extra.length) {
  console.error("Usage: node Tools/boundary-pilot.mjs --engine-commit <full SHA>");
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(await compare(commit)));
  } catch (error) {
    console.error(`Boundary pilot stopped: ${error.message}`);
    process.exitCode = 1;
  }
}
