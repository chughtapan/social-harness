/** @file Each signature tracks a separate value for each group and condition. */

import { Duration, Number as Num } from "effect";

const HOUR = Duration.toMillis("1 hour");
const HOURLY_DECAY = 2 ** (-1 / 24);
const DRAIN = 2;

/**
 * Feed points in event store order. Concurrent conversations can produce
 * timestamps out of order.
 */
export interface MonitoringAggregate {
  /**
   * An earlier timestamp does not undo points the aggregate has already
   * processed.
   */
  readonly valueAt: (timestamp: number) => number;
  readonly add: (point: MonitoringPoint) => void;
}

interface MonitoringPoint {
  readonly timestamp: number;
  readonly client: string;
  readonly weight: number;
}

/**
 * Sums weights over a rolling window in hours. A point expires exactly at the
 * window boundary.
 */
export function createCount(hours: number): MonitoringAggregate {
  return createWindow(hours, (points) =>
    Num.sumAll(points.map(({ weight }) => weight)),
  );
}

/**
 * Counts each Client Agent once per window, regardless of its number of
 * observations.
 */
export function createClientCount(hours: number): MonitoringAggregate {
  return createWindow(
    hours,
    (points) => new Set(points.map(({ client }) => client)).size,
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
      score = Num.clamp(score + weight, { minimum: 0, maximum: highest });
    },
  };
}

/**
 * Tracks excess increases in a count (CUSUM). Each new point contributes only
 * the change it causes, so a repeat client can contribute zero.
 */
export function createIncrease(
  count: MonitoringAggregate,
): MonitoringAggregate {
  const state: IncreaseState = {
    excess: 0,
    drainedTo: 0,
    usual: 0,
    recent: [0, 0, 0],
  };
  return {
    valueAt: (timestamp) => {
      drain(state, timestamp);
      return state.excess;
    },
    add: (point) => {
      const { timestamp } = point;
      const before = count.valueAt(timestamp);
      count.add(point);
      const increase = count.valueAt(timestamp) - before;
      drain(state, timestamp);
      state.excess += increase;
      state.recent[2] += increase;
    },
  };
}

function createWindow(
  hours: number,
  total: (points: readonly MonitoringPoint[]) => number,
): MonitoringAggregate {
  let points: readonly MonitoringPoint[] = [];
  const recent = (timestamp: number) =>
    points.filter((point) => timestamp - point.timestamp < hours * HOUR);
  return {
    valueAt: (timestamp) => total(recent(timestamp)),
    add: (point) => {
      points = [...recent(point.timestamp), point];
    },
  };
}

interface IncreaseState {
  excess: number;
  drainedTo: number;
  /** The hourly moving average excludes the hours in `recent`. */
  usual: number;
  /** The increases of the current hour and the two before it, oldest first. */
  recent: [number, number, number];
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
    state.excess = Math.max(0, state.excess - DRAIN * state.usual * hours);
    state.drainedTo = until;
    if (until === hourEnd) {
      const [oldest, middle, latest] = state.recent;
      state.usual = state.usual * HOURLY_DECAY + oldest * (1 - HOURLY_DECAY);
      state.recent = [middle, latest, 0];
    }
  }
}
