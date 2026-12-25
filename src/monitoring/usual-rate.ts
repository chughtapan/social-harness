/** @file The usual rate at which a count increases, and the running sum that drains at a multiple of it. */

import { Duration } from "effect";

/** A running sum that has seen no increase. */
export function createRunningSum(): RunningSum {
  const usualRate: UsualRate = { average: 0, recent: [0, 0, 0] };
  return { sum: 0, drainedTo: 0, usualRate };
}

/** A sum that increases with a count and drains at a multiple of its usual rate. */
interface RunningSum {
  sum: number;
  /** The time up to which the sum has drained. */
  drainedTo: number;
  /** The usual increase in an hour, as of the hour of `drainedTo`. */
  readonly usualRate: UsualRate;
}

/** A moving average of hourly counts. */
interface UsualRate {
  /** The average, which leaves out the hours in `recent`. */
  average: number;
  /** The counts of the current hour and the two before it, oldest first. */
  recent: [number, number, number];
}

/** Adds an increase to a sum that has drained up to the increase's time. */
export function addIncrease(running: RunningSum, increase: number) {
  running.sum += increase;
  running.usualRate.recent[2] += increase;
}

/** Drains the sum up to `timestamp`, hour by hour, because the usual rate changes with each hour. */
export function drain(running: RunningSum, timestamp: number) {
  while (running.drainedTo < timestamp) {
    const hourEnd = (Math.floor(running.drainedTo / HOUR) + 1) * HOUR;
    const until = Math.min(hourEnd, timestamp);
    const hours = (until - running.drainedTo) / HOUR;
    const drained = DRAIN * running.usualRate.average * hours;
    running.sum = Math.max(0, running.sum - drained);
    running.drainedTo = until;
    if (until === hourEnd) {
      endHour(running.usualRate);
    }
  }
}

/** Ends the current hour, and adds the oldest of the recent hours to the average. */
function endHour(rate: UsualRate) {
  const [oldest, middle, latest] = rate.recent;
  rate.average = rate.average * HOURLY_DECAY + oldest * (1 - HOURLY_DECAY);
  rate.recent = [middle, latest, 0];
}

/** One hour, in milliseconds. */
const HOUR = Duration.toMillis("1 hour");

/** How much weight an hour keeps in the average an hour later. It halves in a day. */
const HOURLY_DECAY = 2 ** (-1 / 24);
/** How many times faster than the usual rate a running sum drains. */
const DRAIN = 2;
