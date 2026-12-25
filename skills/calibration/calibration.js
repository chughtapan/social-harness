/** @file Computes signature thresholds from the visits of legitimate clients. */

import { Array as Arr } from "effect";
import { subjectText } from "../../dist/monitoring/features.js";
import { instanceText } from "../../dist/monitoring/observations.js";
import { HIGHEST_SCORE } from "../../dist/monitoring/reputation.js";
import {
  addRise,
  drain,
  HOUR,
  newRunningSum,
} from "../../dist/monitoring/usual-rate.js";

const DAY = 24 * HOUR;
/** A client's messages further apart than this belong to different visits. */
const VISIT_GAP = HOUR / 2;
/** How long a server counts as new. */
const WEEK = 7 * DAY;

const SIMULATED_CLIENTS = 1_000_000;
/** Each simulated client's visits fall at random times in this period. */
const CLIENT_PERIOD = 30 * DAY;

const PRACTICE_DAYS = 500;
/** The practice days that only fill the averages. */
const WARM_UP_DAYS = 7;
/** Consecutive steps of the conversation load differ by this factor. */
const LOAD_STEP = 1.1;
/** The lowest load with its own threshold. */
const LOWEST_LOAD = 0.01;
/** The highest load with its own threshold, as a multiple of the expected load. */
const LOAD_RANGE = 10;
/** The false alarms a day allowed to one running sum, from the most to the fewest. */
const SUM_ALARM_RATES = Array.from({ length: 45 }, (_, i) => 4 * 0.84 ** i);

/**
 * Splits observations, in append order, into visits. A visit has the number of
 * conversations it started and its messages, each with its type, its time since
 * the visit's first message and whether the client sent it.
 */
export function visitsOf(observations) {
  const latest = new Map();
  const visits = [];
  for (const observation of observations) {
    const { client, timestamp, startsConversation, message } = observation;
    const clientText = subjectText({ client });
    let visit = latest.get(clientText);
    if (visit === undefined || timestamp - visit.lastAt > VISIT_GAP) {
      visit = { startedAt: timestamp, conversations: 0, messages: [] };
      latest.set(clientText, visit);
      visits.push(visit);
    }
    visit.lastAt = timestamp;
    visit.conversations += startsConversation ? 1 : 0;
    if (observation.result === "blocked") {
      continue;
    }
    const { messageType } = observation;
    if (messageType !== undefined) {
      visit.messages.push({
        type: JSON.stringify([messageType.norm, messageType.type]),
        offset: timestamp - visit.startedAt,
        fromClient: message.sender !== "server",
      });
    }
  }
  return visits;
}

/**
 * The share of instances that clients abandoned by the end of the
 * observations: those in which the server sent the last message, among those
 * and the ended ones. A client that answered late did not abandon.
 */
export function abandonmentOf(observations) {
  const last = new Map();
  for (const observation of observations) {
    const { conversationId, message, messageType } = observation;
    const { startsInstance, endsInstance } = observation;
    if (messageType === undefined || (startsInstance && endsInstance)) {
      continue;
    }
    const instance = instanceText(conversationId, messageType.norm);
    const isOpen = (last.get(instance) ?? "ended") !== "ended";
    if (startsInstance || isOpen) {
      const sender = message.sender === "server" ? "server" : "client";
      last.set(instance, endsInstance ? "ended" : sender);
    }
  }
  const states = [...last.values()];
  const abandoned = states.filter((state) => state === "server").length;
  const ended = states.filter((state) => state === "ended").length;
  return abandoned / (abandoned + ended);
}

/**
 * The client signatures. Each threshold is the lowest value that keeps the
 * share of legitimate clients who reach it within the alert share, which the
 * message types divide equally. With `usualAbandonment`, a client's
 * reputation lowers its thresholds.
 */
export function clientSignatures(
  visits,
  { alertShare, returnVisits, windowHours, usualAbandonment, random },
) {
  const types = typesOf(visits);
  const peaks = clientPeaks(visits, {
    returnVisits,
    window: windowHours * HOUR,
    random,
  });
  const thresholdFor = (reached, share) =>
    usualAbandonment === undefined
      ? lowestWithin(reached, share)
      : {
          feature: "client-reputation",
          usualAbandonment,
          levels: reputationLevels(reached, share),
        };

  const signatures = {
    "client-conversations": {
      type: "threshold",
      feature: "client-conversation-load",
      windowHours,
      threshold: thresholdFor(peaks.get("conversations"), alertShare),
    },
  };
  for (const type of types) {
    signatures[`client-messages-${nameOf(type)}`] = {
      type: "threshold",
      feature: "client-message-type-load",
      messageType: messageTypeOf(type),
      windowHours,
      threshold: thresholdFor(peaks.get(type), alertShare / types.length),
    };
  }
  return signatures;
}

/**
 * The server-wide signatures of each message type that only clients send, at
 * the most sensitive thresholds that keep each kind of signature within a
 * quarter of the false alarms allowed a week. `load` is the expected number
 * of conversations an hour. Unless the server is settled, base thresholds
 * hold its first week, when it does not know its usual rates, to the same
 * false alarms.
 */
export function serverSignatures(
  visits,
  { load, weeklyAlarms, windowHours, isSettled, random },
) {
  const fromServer = visits.flatMap(({ messages }) =>
    messages.filter((each) => !each.fromClient).map((each) => each.type),
  );
  const serverTypes = new Set(fromServer);
  const types = typesOf(visits).filter((type) => !serverTypes.has(type));
  const conversationsPerVisit =
    visits.reduce((sum, visit) => sum + visit.conversations, 0) / visits.length;
  const practice = practiceVisits(visits, load / conversationsPerVisit, random);
  const loadSteps = hourlyLoadSteps(practice, load, PRACTICE_DAYS * DAY);
  const newServerSteps = hourlyLoadSteps(practice, load, WEEK);
  const kindDailyAlarms = weeklyAlarms / 7 / 4;

  const signatures = {};
  const window = windowHours * HOUR;
  const visitsPerWindow = windowHours / conversationsPerVisit;
  for (const { feature, label, intervalsOf, countOf } of [
    {
      feature: "message-type-load",
      label: "messages",
      intervalsOf: messageIntervals,
      countOf: (own) => own.length,
    },
    {
      feature: "message-type-clients",
      label: "clients",
      intervalsOf: clientIntervals,
      countOf: (own) => Math.min(own.length, 1),
    },
  ]) {
    const tails = types.map((type) => {
      const shares = countShares(visits, type, countOf);
      return tailTable(shares, visitsPerWindow, load);
    });
    const streams = types.map((type) =>
      streamOf(practice, type, (offsets) => intervalsOf(offsets, window)),
    );
    const tail = largestTail(streams, tails, loadSteps, kindDailyAlarms);
    const sums = runningSumThresholds(streams, kindDailyAlarms, isSettled);
    const typeAlarms = (kindDailyAlarms * PRACTICE_DAYS) / types.length;
    for (const [index, type] of types.entries()) {
      const messageType = messageTypeOf(type);
      const isRare = ({ at, count }) => {
        const reached = tails[index][newServerSteps[Math.floor(at / HOUR)]];
        return (reached[count] ?? 0) <= tail;
      };
      const base = isSettled
        ? 1
        : baseThresholdOf(streams[index], isRare, typeAlarms);
      signatures[`server-${label}-${nameOf(type)}`] = {
        type: "threshold",
        feature,
        messageType,
        windowHours,
        threshold: {
          feature: "conversation-load",
          levels: loadLevels(tails[index], tail, base),
        },
      };
      signatures[`server-${label}-sum-${nameOf(type)}`] = {
        type: "cusum",
        feature,
        messageType,
        windowHours,
        ...sums[index],
      };
    }
  }
  return signatures;
}

function typesOf(visits) {
  const types = visits.flatMap(({ messages }) =>
    messages.map((each) => each.type),
  );
  return [...new Set(types)].sort();
}

function messageTypeOf(type) {
  const [norm, name] = JSON.parse(type);
  return { norm, type: name };
}

function nameOf(type) {
  return JSON.parse(type).join(".");
}

/**
 * Simulates clients who each make one visit and a Poisson number more, and
 * returns, for `conversations` and each type, the share of clients whose
 * highest count in a window reaches each number.
 */
function clientPeaks(visits, { returnVisits, window, random }) {
  /** For each visit, its number of conversations and of messages of each type. */
  const visitCounts = visits.map(({ conversations, messages }) => {
    const counts = new Map([["conversations", conversations]]);
    for (const { type } of messages) {
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    return [...counts];
  });
  const histograms = new Map();
  for (let client = 0; client < SIMULATED_CLIENTS; client += 1) {
    const made = Array.from(
      { length: 1 + poisson(returnVisits, random) },
      () => ({
        at: random() * CLIENT_PERIOD,
        counts: visitCounts[Math.floor(random() * visits.length)],
      }),
    );
    const peaks = new Map();
    for (const { at } of made) {
      const inWindow = new Map();
      for (const visit of made) {
        if (visit.at > at || at - visit.at >= window) {
          continue;
        }
        for (const [counted, count] of visit.counts) {
          inWindow.set(counted, (inWindow.get(counted) ?? 0) + count);
        }
      }
      for (const [counted, count] of inWindow) {
        peaks.set(counted, Math.max(peaks.get(counted) ?? 0, count));
      }
    }
    for (const [counted, peak] of peaks) {
      const histogram = histograms.get(counted) ?? [];
      histogram[peak] = (histogram[peak] ?? 0) + 1;
      histograms.set(counted, histogram);
    }
  }
  return new Map(
    [...histograms].map(([counted, each]) => [counted, shareReaching(each)]),
  );
}

/** The share of clients at or above each count, from a histogram of the counts above 0. */
function shareReaching(histogram) {
  const clients = Arr.scanRight(histogram, 0, (sum, count = 0) => sum + count);
  return clients.map((each) => each / SIMULATED_CLIENTS);
}

function lowestWithin(reached, share) {
  let count = 1;
  while (reached[count] > share) {
    count += 1;
  }
  return count;
}

/** The thresholds by reputation score: a score of s multiplies the alert share by e^s. */
function reputationLevels(reached, share) {
  const highest = lowestWithin(reached, share);
  const levels = [{ from: 0, threshold: highest }];
  for (let count = highest - 1; count >= 1; count -= 1) {
    const from = Math.log(reached[count] / share);
    if (from > HIGHEST_SCORE) {
      break;
    }
    if (from <= levels.at(-1).from) {
      levels.at(-1).threshold = count;
      continue;
    }
    levels.push({ from, threshold: count });
  }
  return levels;
}

/** Visits at random times over the practice days, `rate` an hour. */
function practiceVisits(visits, rate, random) {
  const practice = [];
  let at = 0;
  for (;;) {
    at += (-Math.log(1 - random()) / rate) * HOUR;
    if (at >= PRACTICE_DAYS * DAY) {
      return practice;
    }
    practice.push({ at, visit: visits[Math.floor(random() * visits.length)] });
  }
}

/** The step of the conversation load in each practice hour, for a server that starts anew after each period. */
function hourlyLoadSteps(practice, load, period) {
  const started = new Float64Array(PRACTICE_DAYS * 24);
  for (const { at, visit } of practice) {
    started[Math.floor(at / HOUR)] += visit.conversations;
  }
  let running = newRunningSum();
  const steps = new Int32Array(started.length);
  for (const [hour, count] of started.entries()) {
    if ((hour * HOUR) % period === 0) {
      running = newRunningSum(hour * HOUR);
    }
    drain(running, hour * HOUR);
    steps[hour] = stepOf(running.rises.average, load);
    addRise(running, count);
  }
  return steps;
}

/** The step whose loads include this one. A step's threshold is that of its highest load. */
function stepOf(load, expectedLoad) {
  const step = Math.ceil(Math.log(load / LOWEST_LOAD) / Math.log(LOAD_STEP));
  return Math.min(Math.max(step, 0), lastStep(expectedLoad));
}

function lastStep(expectedLoad) {
  const range = (LOAD_RANGE * expectedLoad) / LOWEST_LOAD;
  return Math.ceil(Math.log(range) / Math.log(LOAD_STEP));
}

/** When each message of the type counts, as its start and end. */
function messageIntervals(offsets, window) {
  return offsets.map((offset) => [offset, offset + window]);
}

/** When the visit's client counts, as starts and ends. */
function clientIntervals(offsets, window) {
  const intervals = [];
  for (const offset of offsets) {
    const current = intervals.at(-1);
    if (current !== undefined && offset < current[1]) {
      current[1] = offset + window;
    } else {
      intervals.push([offset, offset + window]);
    }
  }
  return intervals;
}

/** The sorted times at which a type's count rises by one and falls by one. */
function streamOf(practice, type, intervalsOf) {
  const intervalsByVisit = new Map();
  const starts = [];
  const ends = [];
  for (const { at, visit } of practice) {
    let intervals = intervalsByVisit.get(visit);
    if (intervals === undefined) {
      const own = visit.messages.filter((each) => each.type === type);
      intervals = intervalsOf(own.map((each) => each.offset));
      intervalsByVisit.set(visit, intervals);
    }
    for (const [start, end] of intervals) {
      starts.push(at + start);
      ends.push(at + end);
    }
  }
  return {
    starts: Float64Array.from(starts).sort(),
    ends: Float64Array.from(ends).sort(),
  };
}

/** The share of visits with each count of messages of the type. */
function countShares(visits, type, countOf) {
  const shares = [];
  for (const { messages } of visits) {
    const count = countOf(messages.filter((each) => each.type === type));
    shares[count] = (shares[count] ?? 0) + 1 / visits.length;
  }
  return shares;
}

/**
 * For each step of the load, the probabilities that the count in a window
 * reaches 0, 1, 2 and so on. Visits arrive at random and each adds its own
 * count: a compound Poisson distribution, computed with Panjer's recursion.
 * `visitsPerWindow` is the number of visits at a load of one.
 */
function tailTable(shares, visitsPerWindow, load) {
  return Arr.makeBy(lastStep(load) + 1, (step) =>
    shareReachingCounts(
      LOWEST_LOAD * LOAD_STEP ** step * visitsPerWindow,
      shares,
    ),
  );
}

/**
 * The probability that visits at this rate, whose own counts have these
 * shares, together reach each count from 0.
 */
function shareReachingCounts(rate, shares) {
  const mean =
    rate * shares.reduce((sum, share, count) => sum + share * count, 0);
  // Relative to the first, which can be too small for a number.
  let weights = [1];
  const isOver = () =>
    weights.slice(-shares.length).every((each) => each === 0);
  for (let total = 1; total <= mean || !isOver(); total += 1) {
    let weight = 0;
    for (let k = 1; k <= Math.min(total, shares.length - 1); k += 1) {
      weight += ((rate * k) / total) * (shares[k] ?? 0) * weights[total - k];
    }
    if (weight > 1e200) {
      weights = weights.map((each) => each / 1e200);
      weight /= 1e200;
    }
    weights.push(weight < 1e-300 && total > mean ? 0 : weight);
  }
  const reached = Arr.scanRight(weights, 0, (sum, weight) => sum + weight);
  return reached.map((each) => each / reached[0]);
}

/** The largest probability at which alerts on counts that rare stay within the daily alarms. */
function largestTail(streams, tails, loadSteps, dailyAlarms) {
  const rarest = new Float64Array(PRACTICE_DAYS * 24).fill(1);
  for (const [index, stream] of streams.entries()) {
    for (const { at, count } of runningSums(stream, 0, PRACTICE_DAYS * DAY)) {
      const hour = Math.floor(at / HOUR);
      const reached = tails[index][loadSteps[hour]];
      rarest[hour] = Math.min(rarest[hour], reached[count] ?? 0);
    }
  }
  const ordered = rarest.slice(WARM_UP_DAYS * 24).sort();
  const allowed = Math.floor(dailyAlarms * (PRACTICE_DAYS - WARM_UP_DAYS));
  // Every hour as rare as the first one over the allowance would alert with it.
  return ordered.findLast((each) => each < ordered[allowed]) ?? 0;
}

/** The load's thresholds at this probability, one entry for each load at which the threshold changes. */
function loadLevels(tails, tail, base) {
  const levels = [];
  for (const [step, reached] of tails.entries()) {
    const threshold = Math.max(base, lowestWithin(reached, tail));
    if (threshold !== levels.at(-1)?.threshold) {
      const from = step === 0 ? 0 : LOWEST_LOAD * LOAD_STEP ** (step - 1);
      levels.push({ from, threshold });
    }
  }
  return levels;
}

/**
 * The thresholds and base thresholds of the running sums. Each sum may raise
 * the same number of false alarms, the most that keeps them together within
 * the daily alarms.
 */
function runningSumThresholds(streams, dailyAlarms, isSettled) {
  const settled = streams.map((stream) => hourlyPeaks(stream));
  const days = PRACTICE_DAYS - WARM_UP_DAYS;
  for (const rate of SUM_ALARM_RATES) {
    const thresholds = settled.map((peaks) =>
      Math.max(2, lowestExceededBy(peaks.values(), rate * days)),
    );
    const alarmHours = new Set(
      settled.flatMap((peaks, index) =>
        [...peaks.keys()].filter(
          (hour) => peaks.get(hour) >= thresholds[index],
        ),
      ),
    );
    if (alarmHours.size <= dailyAlarms * days) {
      return streams.map((stream, index) => {
        const threshold = thresholds[index];
        const isReached = ({ sum }) => sum >= threshold;
        const alarms = rate * PRACTICE_DAYS;
        const baseThreshold = isSettled
          ? 1
          : baseThresholdOf(stream, isReached, alarms);
        return { threshold, baseThreshold };
      });
    }
  }
  throw new Error("The running sums cannot stay within these false alarms.");
}

/** The lowest whole number of one or more that at most `allowed` of the values reach. */
function lowestExceededBy(values, allowed) {
  const ordered = [...values].sort((a, b) => b - a);
  const first = ordered[Math.floor(allowed)] ?? 0;
  return Math.floor(first) + 1;
}

/** The highest running sum in each hour after the warm-up. */
function hourlyPeaks(stream) {
  const peaks = new Map();
  for (const { at, sum } of runningSums(stream, 0, PRACTICE_DAYS * DAY)) {
    const hour = Math.floor(at / HOUR);
    if (hour >= WARM_UP_DAYS * 24) {
      peaks.set(hour, Math.max(peaks.get(hour) ?? 0, sum));
    }
  }
  return peaks;
}

/**
 * The base threshold that holds a signature to this many false alarms when
 * the server starts anew each week and does not know its usual rate yet.
 * `isReached` says whether the signature would alert after a rise.
 */
function baseThresholdOf(stream, isReached, alarms) {
  const counts = new Map();
  for (let from = 0; from < PRACTICE_DAYS * DAY; from += WEEK) {
    const until = Math.min(from + WEEK, PRACTICE_DAYS * DAY);
    for (const rise of runningSums(stream, from, until)) {
      if (isReached(rise)) {
        const hour = Math.floor(rise.at / HOUR);
        counts.set(hour, Math.max(counts.get(hour) ?? 0, rise.count));
      }
    }
  }
  return lowestExceededBy(counts.values(), alarms);
}

/** The running sum and the count after each rise of a server that starts at `from`. */
function* runningSums({ starts, ends }, from, until) {
  const running = newRunningSum(from);
  const first = firstAtOrAfter(starts, from);
  const last = firstAtOrAfter(starts, until);
  let ended = firstAtOrAfter(ends, from);
  for (let index = first; index < last; index += 1) {
    const at = starts[index];
    drain(running, at);
    addRise(running, 1);
    while (ends[ended] <= at) {
      ended += 1;
    }
    yield {
      at,
      sum: running.sum,
      count: Math.min(index + 1 - ended, index + 1 - first),
    };
  }
}

function firstAtOrAfter(times, time) {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (times[middle] < time) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function poisson(mean, random) {
  const limit = Math.exp(-mean);
  let count = 0;
  for (let product = random(); product > limit; product *= random()) {
    count += 1;
  }
  return count;
}
