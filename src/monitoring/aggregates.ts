/** @file Computes a running value from a group’s weighted observations. */

import { Duration, Number as Numbers } from "effect";

const HOUR = Duration.toMillis("1 hour");
const HOURLY_DECAY = 2 ** (-1 / 24);
const DRAIN = 2;

/**
 * Add observations in event store order. Concurrent conversations can produce
 * timestamps out of order.
 */
export interface MonitoringAggregate {
  /**
   * An earlier timestamp does not undo observations the aggregate has already
   * processed.
   */
  readonly valueAt: (timestamp: number) => number;
  readonly add: (observation: WeightedObservation) => void;
}

interface WeightedObservation {
  readonly timestamp: number;
  readonly client: string;
  readonly weight: number;
}

/**
 * Sums weights over a rolling window in hours. An observation expires exactly
 * at the window boundary.
 */
export function createCount(hours: number): MonitoringAggregate {
  return createWindow(hours, (observations) =>
    Numbers.sumAll(observations.map(({ weight }) => weight)),
  );
}

/**
 * Counts each Client Agent once per window, regardless of its number of
 * observations.
 */
export function createClientCount(hours: number): MonitoringAggregate {
  return createWindow(
    hours,
    (observations) => new Set(observations.map(({ client }) => client)).size,
  );
}

/**
 * Clamps the running score between zero and `highest` after every
 * observation.
 */
export function createScore(highest: number): MonitoringAggregate {
  let score = 0;
  return {
    valueAt: () => score,
    add: ({ weight }) => {
      score = Numbers.clamp(score + weight, { minimum: 0, maximum: highest });
    },
  };
}

/**
 * Tracks excess increases in a count (CUSUM). Each new observation contributes
 * only the change it causes, so a repeat client can contribute zero.
 */
export function createIncrease(
  count: MonitoringAggregate,
): MonitoringAggregate {
  const state: IncreaseState = {
    excess: 0,
    drainedTo: 0,
    usualRate: 0,
    recentIncreases: [0, 0, 0],
  };
  return {
    valueAt: (timestamp) => {
      drain(state, timestamp);
      return state.excess;
    },
    add: (observation) => {
      const { timestamp } = observation;
      const before = count.valueAt(timestamp);
      count.add(observation);
      const increase = count.valueAt(timestamp) - before;
      drain(state, timestamp);
      state.excess += increase;
      state.recentIncreases[2] += increase;
    },
  };
}

function createWindow(
  hours: number,
  total: (observations: readonly WeightedObservation[]) => number,
): MonitoringAggregate {
  let observations: readonly WeightedObservation[] = [];
  const inWindow = (timestamp: number) =>
    observations.filter((each) => timestamp - each.timestamp < hours * HOUR);
  return {
    valueAt: (timestamp) => total(inWindow(timestamp)),
    add: (observation) => {
      observations = [...inWindow(observation.timestamp), observation];
    },
  };
}

interface IncreaseState {
  excess: number;
  drainedTo: number;
  /** The hourly moving average excludes the hours in `recentIncreases`. */
  usualRate: number;
  /** The increases of the current hour and the two before it, oldest first. */
  recentIncreases: [number, number, number];
}

/**
 * Each hour can have a different drain rate, even when no observations
 * arrive.
 */
function drain(state: IncreaseState, timestamp: number) {
  while (state.drainedTo < timestamp) {
    const hourEnd = (Math.floor(state.drainedTo / HOUR) + 1) * HOUR;
    const until = Math.min(hourEnd, timestamp);
    const hours = (until - state.drainedTo) / HOUR;
    state.excess = Math.max(0, state.excess - DRAIN * state.usualRate * hours);
    state.drainedTo = until;
    if (until === hourEnd) {
      const [oldest, middle, latest] = state.recentIncreases;
      state.usualRate =
        state.usualRate * HOURLY_DECAY + oldest * (1 - HOURLY_DECAY);
      state.recentIncreases = [middle, latest, 0];
    }
  }
}
