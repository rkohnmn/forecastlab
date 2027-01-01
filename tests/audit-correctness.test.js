/**
 * Regression tests for audit-found correctness bugs.
 * Executed via Node.js native test runner: `node --test tests/*.test.js`
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  fitETSModel,
  validateTemporalSeries,
  evaluateChronologicalHoldout,
  imputeSeriesTrainingOnly,
  classicalDecomposition,
  fitForecastModel
} from "../js/math-engine.js";
import { parseDelimitedText, encodeStateToHash, decodeStateFromHash } from "../js/exporters.js";
import { PRESET_DATASETS } from "../js/presets.js";

test("undamped ETS seasonal models ignore a caller-supplied damping coefficient", () => {
  const y = PRESET_DATASETS.airline_passengers.observations.map(o => o.value);
  const ts = PRESET_DATASETS.airline_passengers.observations.map(o => o.timestamp);

  for (const modelType of ["ETS_AAA", "ETS_MAM"]) {
    const undamped = fitETSModel(y, ts, { modelType, horizon: 6, seasonalPeriod: 12 });
    const withSliderPhi = fitETSModel(y, ts, { modelType, horizon: 6, seasonalPeriod: 12, phi: 0.92 });
    assert.equal(undamped.valid, true);
    assert.equal(withSliderPhi.valid, true);
    assert.ok(Math.abs(undamped.pointForecasts[0] - withSliderPhi.pointForecasts[0]) < 1e-10);
    assert.ok(Math.abs(undamped.pointForecasts[5] - withSliderPhi.pointForecasts[5]) < 1e-10);
    assert.ok(Math.abs(undamped.informationCriteria.aicc - withSliderPhi.informationCriteria.aicc) < 1e-8);
  }
});

test("damped-trend ETS still honors the damping coefficient", () => {
  const y = PRESET_DATASETS.retail_turnover.observations.map(o => o.value);
  const ts = PRESET_DATASETS.retail_turnover.observations.map(o => o.timestamp);
  const damped = fitETSModel(y, ts, { modelType: "ETS_AAdN", horizon: 4, seasonalPeriod: 4, phi: 0.85, optimize: false, alpha: 0.3, beta: 0.05 });
  const lessDamped = fitETSModel(y, ts, { modelType: "ETS_AAdN", horizon: 4, seasonalPeriod: 4, phi: 0.98, optimize: false, alpha: 0.3, beta: 0.05 });
  assert.equal(damped.valid, true);
  assert.equal(lessDamped.valid, true);
  assert.equal(damped.parameters.phi, 0.85);
  assert.equal(lessDamped.parameters.phi, 0.98);
  assert.notEqual(damped.pointForecasts[3], lessDamped.pointForecasts[3]);
});

test("ETS(M,A,M) trend update uses the pre-update level and slope", () => {
  const y = PRESET_DATASETS.airline_passengers.observations.map(o => o.value);
  const m = 12;
  const fit = fitETSModel(y, [], { modelType: "ETS_MAM", horizon: 4, seasonalPeriod: m });
  assert.equal(fit.valid, true);

  const { alpha, beta, gamma, l0, b0 } = fit.parameters;
  const s0 = classicalDecomposition(y, m, "multiplicative").seasonal.slice(0, m);

  const replay = (useUpdatedLevel) => {
    let l = l0;
    let b = b0;
    const s = [...s0];
    const fitted = [];
    for (let t = 0; t < y.length; t++) {
      const sPrev = s[t % m];
      const prevLevelTrend = l + b;
      const mu = prevLevelTrend * sPrev;
      fitted.push(mu);
      const relErr = (y[t] - mu) / mu;
      l = prevLevelTrend * (1 + alpha * relErr);
      b = b + beta * (useUpdatedLevel ? (l + b) : prevLevelTrend) * relErr;
      s[t % m] = sPrev * (1 + gamma * relErr);
    }
    return fitted;
  };

  const correct = replay(false);
  const buggy = replay(true);
  let maxCorrect = 0;
  let maxBuggy = 0;
  for (let i = 0; i < y.length; i++) {
    maxCorrect = Math.max(maxCorrect, Math.abs(fit.fittedValues[i] - correct[i]));
    maxBuggy = Math.max(maxBuggy, Math.abs(fit.fittedValues[i] - buggy[i]));
  }
  assert.ok(maxCorrect < 1e-8, `engine should match the pre-update recursion, max diff ${maxCorrect}`);
  assert.ok(maxBuggy > 1e-4, "the post-update recursion should remain distinguishable");
});

test("validation retains original row indexes after sorting and dropping duplicates", () => {
  const unordered = [
    { obs_id: "a", timestamp: "2025-03", value: 30 },
    { obs_id: "b", timestamp: "2025-01", value: 10 },
    { obs_id: "c", timestamp: "2025-02", value: 20 },
    { obs_id: "d", timestamp: "2025-02", value: 999 },
    { obs_id: "e", timestamp: "2025-04", value: 40 }
  ];
  const val = validateTemporalSeries(unordered);
  assert.equal(val.valid, true);
  assert.deepEqual(val.observations.map(o => o.originalRowIndex), [1, 2, 0, 4]);
  assert.deepEqual(val.observations.map(o => o.value), [10, 20, 30, 40]);
});

test("holdout evaluation must receive unimputed values so training fills cannot read the test set", () => {
  const raw = [10, 20, 30, null, 50, 60, 70, 80];
  const leaked = imputeSeriesTrainingOnly(raw.map(v => ({ value: v })), "linear").map(o => o.value);
  const clean = evaluateChronologicalHoldout(raw, [], { modelType: "NAIVE", imputationMethod: "linear" }, 4);
  const contaminated = evaluateChronologicalHoldout(leaked, [], { modelType: "NAIVE" }, 4);
  assert.equal(clean.valid, true);
  assert.equal(contaminated.valid, true);
  assert.deepEqual(clean.trainActual, [10, 20, 30, 30]);
  assert.deepEqual(contaminated.trainActual, [10, 20, 30, 40]);
  assert.equal(clean.fit.pointForecasts[0], 30);
  assert.equal(contaminated.fit.pointForecasts[0], 40);
});

test("CSV import keeps predictors that are missing on the first data row", () => {
  const parsed = parseDelimitedText("t,y,p\n2026-01,1,\n2026-02,2,3\n2026-03,3,4\n2026-04,4,5");
  assert.equal(parsed.valid, true);
  const predictorNames = [...new Set(parsed.observations.flatMap(o => Object.keys(o.predictors || {})))];
  assert.deepEqual(predictorNames, ["p"]);
  assert.equal(parsed.observations[1].predictors.p, 3);
});

test("URL hash state preserves exogenous predictors", () => {
  const ds = PRESET_DATASETS.energy_temp_demand;
  const hash = encodeStateToHash({
    presetId: ds.id,
    modelType: "DYN_REG",
    horizon: 12,
    seasonalPeriod: 12,
    frequency: "monthly",
    observations: ds.observations
  });
  const decoded = decodeStateFromHash(hash);
  assert.equal(decoded.observations.length, ds.observations.length);
  assert.equal(decoded.observations[0].predictors.temp_index, ds.observations[0].predictors.temp_index);
  assert.equal(decoded.observations[0].predictors.ind_index, ds.observations[0].predictors.ind_index);
});

test("dynamic regression on the electricity preset succeeds without seasonal dummies", () => {
  const ds = PRESET_DATASETS.energy_temp_demand;
  const y = ds.observations.map(o => o.value);
  const ts = ds.observations.map(o => o.timestamp);
  const preds = ds.observations.map(o => o.predictors);
  const withDummies = fitForecastModel(y, ts, {
    modelType: "DYN_REG",
    predictorNames: ds.predictorNames,
    trainPredictors: preds,
    futurePredictors: ds.futurePredictorsBaseline,
    horizon: 12,
    seasonalPeriod: 12,
    includeTrend: true,
    seasonalType: "dummies"
  });
  const withoutSeason = fitForecastModel(y, ts, {
    modelType: "DYN_REG",
    predictorNames: ds.predictorNames,
    trainPredictors: preds,
    futurePredictors: ds.futurePredictorsBaseline,
    horizon: 12,
    seasonalPeriod: 12,
    includeTrend: true,
    seasonalType: "none"
  });
  assert.equal(withDummies.valid, false);
  assert.equal(withDummies.code, "SINGULAR_MATRIX");
  assert.equal(withoutSeason.valid, true);
  assert.equal(withoutSeason.pointForecasts.length, 12);
});
