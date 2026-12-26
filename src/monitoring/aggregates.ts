/** @file The aggregates that turn the observations of one group into a value over time. */

import { Duration, Number as Num } from "effect";

/** One hour, in milliseconds. */
const HOUR = Duration.toMillis("1 hour");
/** How much weight an hour keeps in the usual rate an hour later. It halves in a day. */
const HOURLY_DECAY = 2 ** (-1 / 24);
/** How many times faster than the usual rate the sum of increases drains. */
const DRAIN = 2;

/** A value over time, kept up to date from the observations of one group. */
export interface MonitoringAggregate {
  /** Returns the value at a time. A time before the last point still counts every point added so far. */
  readonly valueAt: (timestamp: number) => number;
  /** Adds a point. Points come in append order, so a timestamp can be slightly before the last one. */
  readonly add: (point: MonitoringPoint) => void;
}

/** An observation as an aggregate reads it. */
interface MonitoringPoint {
  readonly timestamp: number;
  /** The same for two points of one Client Agent. */
  readonly client: string;
  /** The weight that the signature gives the observation's feature. */
  readonly weight: number;
}

/** The weights of the last hours, added up. */
export function createCount(hours: number): MonitoringAggregate {
  return createWindow(hours, (points) =>
    Num.sumAll(points.map(({ weight }) => weight)),
  );
}

/** How many clients have a point in the last hours. */
export function createClientCount(hours: number): MonitoringAggregate {
  return createWindow(
    hours,
    (points) => new Set(points.map(({ client }) => client)).size,
  );
}

/** The weights added up over all time, held between 0 and `highest` after each. */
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
 * How far a count has gone above its usual rate (CUSUM): an excess that
 * increases with the count and drains at twice the count's usual rate.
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
  /** The time up to which the excess has drained. */
  drainedTo: number;
  /** The usual increase in an hour: a moving average that leaves out the hours in `recent`. */
  usual: number;
  /** The increases of the current hour and the two before it, oldest first. */
  recent: [number, number, number];
}

/** Drains the excess up to `timestamp`, hour by hour, because the usual increase changes with each hour. */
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
