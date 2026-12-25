/** @file Computes signature thresholds from the visits of legitimate clients. */

import { HOUR, subjectText } from "../../dist/monitoring/features.js";
import { HIGHEST_SCORE } from "../../dist/monitoring/reputation.js";
import {
  addRise,
  drain,
  newRunningSum,
} from "../../dist/monitoring/usual-rate.js";

const DAY = 24 * HOUR;
/** A client's messages further apart than this belong to different visits. */
const VISIT_GAP = HOUR / 2;
/** The window of the client features, and the start of a new server. */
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
    for (const messageType of observation.messageTypes) {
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
    if (observation.result === "blocked") {
      continue;
    }
    const { conversationId, message, startsInstance, endsInstance } =
      observation;
    if (startsInstance && endsInstance) {
      continue;
    }
    for (const { norm } of observation.messageTypes) {
      const instance = JSON.stringify([conversationId, norm]);
      const isOpen = (last.get(instance) ?? "ended") !== "ended";
      if (startsInstance || isOpen) {
        const sender = message.sender === "server" ? "server" : "client";
        last.set(instance, endsInstance ? "ended" : sender);
      }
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
  { alertShare, returnVisits, usualAbandonment, random },
) {
  const types = typesOf(visits);
  const peaks = clientPeaks(visits, returnVisits, random);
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
      threshold: thresholdFor(peaks.get("conversations"), alertShare),
    },
  };
  for (const type of types) {
    signatures[`client-messages-${nameOf(type)}`] = {
      type: "threshold",
      feature: "client-message-type-load",
      messageType: messageTypeOf(type),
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
  { load, weeklyAlarms, isSettled, random },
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
  for (const [feature, label, intervalsOf] of [
    ["message-type-load", "messages", messageIntervals],
    ["message-type-clients", "clients", clientIntervals],
  ]) {
    const tails = types.map((type) =>
      tailTable(visits, type, feature, conversationsPerVisit),
    );
    const streams = types.map((type) => streamOf(practice, type, intervalsOf));
    const tail = largestTail(streams, tails, loadSteps, kindDailyAlarms);
    const sums = runningSumThresholds(streams, kindDailyAlarms, isSettled);
    const typeAlarms = (kindDailyAlarms * PRACTICE_DAYS) / types.length;
    for (const [index, type] of types.entries()) {
      const messageType = messageTypeOf(type);
      const isRare = ({ at, count }) => {
        const reached = tails[index](newServerSteps[Math.floor(at / HOUR)]);
        return (reached[count] ?? 0) <= tail;
      };
      const base = isSettled
        ? 1
        : baseThresholdOf(streams[index], isRare, typeAlarms);
      signatures[`server-${label}-${nameOf(type)}`] = {
        type: "threshold",
        feature,
        messageType,
        threshold: {
          feature: "conversation-load",
          levels: loadLevels(tails[index], tail, base, load),
        },
      };
      signatures[`server-${label}-sum-${nameOf(type)}`] = {
        type: "cusum",
        feature,
        messageType,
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
 * highest 7-day count reaches each number.
 */
function clientPeaks(visits, returnVisits, random) {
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
        if (visit.at > at || at - visit.at >= WEEK) {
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
  const reached = [];
  let clients = 0;
  for (let count = histogram.length; count >= 1; count -= 1) {
    clients += histogram[count] ?? 0;
    reached[count] = clients / SIMULATED_CLIENTS;
  }
  return reached;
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
function messageIntervals(offsets) {
  return offsets.map((offset) => [offset, offset + HOUR]);
}

/** When the visit's client counts, as starts and ends. */
function clientIntervals(offsets) {
  const intervals = [];
  for (const offset of offsets) {
    const current = intervals.at(-1);
    if (current !== undefined && offset < current[1]) {
      current[1] = offset + HOUR;
    } else {
      intervals.push([offset, offset + HOUR]);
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

/**
 * Returns the function that gives, for each step of the load, the
 * probabilities that an hour's count reaches 0, 1, 2 and so on. Visits arrive
 * at random and each adds its own count: a compound Poisson distribution,
 * computed with Panjer's recursion.
 */
function tailTable(visits, type, feature, conversationsPerVisit) {
  const shares = [];
  for (const { messages } of visits) {
    const own = messages.filter((each) => each.type === type).length;
    const count = feature === "message-type-clients" ? Math.min(own, 1) : own;
    shares[count] = (shares[count] ?? 0) + 1 / visits.length;
  }
  const tables = new Map();
  return (step) => {
    const known = tables.get(step);
    if (known !== undefined) {
      return known;
    }
    const rate = (LOWEST_LOAD * LOAD_STEP ** step) / conversationsPerVisit;
    const reached = shareReachingCounts(rate, shares);
    tables.set(step, reached);
    return reached;
  };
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
  const reached = [];
  let sum = 0;
  for (let count = weights.length - 1; count >= 0; count -= 1) {
    sum += weights[count];
    reached[count] = sum;
  }
  return reached.map((each) => each / sum);
}

/** The largest probability at which alerts on counts that rare stay within the daily alarms. */
function largestTail(streams, tails, loadSteps, dailyAlarms) {
  const rarest = new Float64Array(PRACTICE_DAYS * 24).fill(1);
  for (const [index, stream] of streams.entries()) {
    for (const { at, count } of runningSums(stream, 0, PRACTICE_DAYS * DAY)) {
      const hour = Math.floor(at / HOUR);
      const reached = tails[index](loadSteps[hour]);
      rarest[hour] = Math.min(rarest[hour], reached[count] ?? 0);
    }
  }
  const ordered = rarest.slice(WARM_UP_DAYS * 24).sort();
  const allowed = Math.floor(dailyAlarms * (PRACTICE_DAYS - WARM_UP_DAYS));
  // Every hour as rare as the first one over the allowance would alert with it.
  return ordered.findLast((each) => each < ordered[allowed]) ?? 0;
}

/** The load's thresholds at this probability, one entry for each load at which the threshold changes. */
function loadLevels(tailsAt, tail, base, expectedLoad) {
  const levels = [];
  for (let step = 0; step <= lastStep(expectedLoad); step += 1) {
    const reached = tailsAt(step);
    const rareEnough = reached.findIndex((each) => each <= tail);
    const exact = rareEnough === -1 ? reached.length : rareEnough;
    const threshold = Math.max(base, exact);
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
    const alarmHours = new Set();
    for (const [index, peaks] of settled.entries()) {
      for (const [hour, peak] of peaks) {
        if (peak >= thresholds[index]) {
          alarmHours.add(hour);
        }
      }
    }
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
