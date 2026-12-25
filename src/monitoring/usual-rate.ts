/** @file The usual rate of an event, and the conversation load and running sum that follow it. */

import { HOUR, type MonitoringFeature } from "./features.js";

/** How much weight an hour keeps in the average an hour later. It halves in a day. */
const HOURLY_DECAY = 2 ** (-1 / 24);
/** How many times faster than the usual rate a running sum drains. */
const DRAIN = 2;

/** A moving average of hourly counts. */
interface UsualRate {
  /** The average, which leaves out the hours in `recent`. */
  average: number;
  /** The counts of the current hour and the two before it, oldest first. */
  recent: [number, number, number];
}

/** A sum that rises with a feature's value and drains at a multiple of its usual rate. */
interface RunningSum {
  sum: number;
  /** The time up to which the sum has drained. */
  drainedTo: number;
  /** The usual rise in an hour, as of the hour of `drainedTo`. */
  readonly rises: UsualRate;
}

/**
 * The usual number of conversations clients start in an hour across the
 * server, whether or not the firewall allowed their first messages.
 */
export function conversationLoad(): MonitoringFeature {
  const running = newRunningSum();
  return {
    observe: ({ startsConversation, timestamp }) => {
      const previous = running.rises.average;
      drain(running, timestamp);
      if (startsConversation) {
        addRise(running, 1);
      }
      return [{ subject: {}, previous, value: running.rises.average }];
    },
  };
}

/** A running sum that has seen no rise by `startedAt`. */
export function newRunningSum(startedAt: number = 0): RunningSum {
  const rises: UsualRate = { average: 0, recent: [0, 0, 0] };
  return { sum: 0, drainedTo: startedAt, rises };
}

/** Adds a rise to a sum that has drained up to the rise's time. */
export function addRise(running: RunningSum, rise: number) {
  running.sum += rise;
  running.rises.recent[2] += rise;
}

/** Drains the sum up to `timestamp`, hour by hour, because the usual rate changes with each hour. */
export function drain(running: RunningSum, timestamp: number) {
  while (running.drainedTo < timestamp) {
    const hourEnd = (Math.floor(running.drainedTo / HOUR) + 1) * HOUR;
    const until = Math.min(hourEnd, timestamp);
    const hours = (until - running.drainedTo) / HOUR;
    const drained = DRAIN * running.rises.average * hours;
    running.sum = Math.max(0, running.sum - drained);
    running.drainedTo = until;
    if (until === hourEnd) {
      endHour(running.rises);
    }
  }
}

/** Ends the current hour, and adds the oldest of the recent hours to the average. */
function endHour(rate: UsualRate) {
  const [oldest, middle, latest] = rate.recent;
  rate.average = rate.average * HOURLY_DECAY + oldest * (1 - HOURLY_DECAY);
  rate.recent = [middle, latest, 0];
}
