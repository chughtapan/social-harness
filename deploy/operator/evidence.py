"""Link recorded alerts to matching observations in a published count window."""

import json
import math

from psycopg.sql import SQL
from starlette.exceptions import HTTPException

import history
from activity import EVENT_ORDER, MESSAGES, PAGE, PREVIEW, filters, number, page, pinned_page

ALERTS = MESSAGES + SQL("""
, raised AS (
  SELECT e.position, e.conversation_id AS id, e.occurred_at_ms AS ms, e.payload,
         e.payload->>'signature' AS signature, e.payload->>'msgId' AS mid,
         m.sender, m.client, m.result, m.structured,
         left(m.body,240) AS body, length(m.body)>240 AS shortened
  FROM events e LEFT JOIN messages m ON m.id=e.conversation_id AND m.mid=e.payload->>'msgId'
    AND m.uses=1 AND m.pos<e.position
  WHERE e.payload->>'type'='monitoring.alert'
    AND e.occurred_at_ms >= %(start)s AND e.occurred_at_ms < %(end)s
    AND e.position <= %(through)s
    AND (%(id)s='' OR e.conversation_id=%(id)s)
    AND (%(signature)s='' OR e.payload->>'signature'=%(signature)s)
    AND (%(q)s='' OR e.position::text=%(number)s OR strpos(lower(concat_ws(' ',
         e.conversation_id,e.payload::text,m.client::text,m.body,
         e.payload#>>'{messageType,norm}' || ' / ' || (e.payload#>>'{messageType,type}'))),
         lower(%(q)s))>0)
)
""")
ALERT_ROWS = (
    ALERTS
    + SQL("""
SELECT count(*) OVER () AS total, position::text AS event, id, ms, signature,
       payload, mid, sender, client, result, structured, body, shortened FROM raised
""")
    + EVENT_ORDER
)
BY_SIGNATURE = ALERTS + SQL("""
SELECT count(*) OVER () AS total, signature, count(*) AS alerts,
       count(DISTINCT id) AS conversations,
       min(ms) AS first, max(ms) AS latest
FROM raised GROUP BY signature ORDER BY alerts DESC, latest DESC, signature
LIMIT %(limit)s OFFSET %(offset)s
""")

OBSERVATION = (
    MESSAGES
    + SQL("""
SELECT """)
    + PREVIEW
    + SQL(", left(body,320) AS body, length(body)>320 AS shortened")
    + SQL(""", uses
FROM messages WHERE id=%(id)s AND mid=%(mid)s AND pos<%(alert)s ORDER BY pos LIMIT 2
""")
)
# The rolling window expires a point at each later match in append order. An earlier
# timestamp arriving next cannot bring an expired point back (src/monitoring/aggregates.ts).
MATCHES = (
    MESSAGES
    + SQL("""
, candidates AS (
  SELECT *, max(delivered_at) OVER (ORDER BY delivered DESC) AS newest FROM messages
  WHERE delivered <= %(anchor)s AND delivered_at > %(low)s
    AND (%(client)s::jsonb IS NULL OR client=%(client)s::jsonb)
    AND (run IS NULL OR run<%(alert)s) AND message_types @> %(type_filter)s::jsonb
), matches AS (
  SELECT * FROM candidates WHERE newest-delivered_at < %(window_ms)s
)
SELECT """)
    + PREVIEW
    + SQL(", left(body,320) AS body, length(body)>320 AS shortened")
    + SQL(""", count(*) OVER () AS total,
  (SELECT count(DISTINCT client) FROM matches) AS clients
FROM matches ORDER BY matches.delivered ASC LIMIT %(limit)s OFFSET %(offset)s
""")
)
STARTS = SQL("""
WITH starts AS (
  SELECT conversation_id AS id, position, occurred_at_ms AS ms, payload->'client' AS client,
         max(occurred_at_ms) OVER (ORDER BY position DESC) AS newest
  FROM events WHERE payload->>'type'='conversation.started' AND position<=%(anchor)s
    AND payload->'client'=%(client)s::jsonb AND occurred_at_ms>%(low)s
)
SELECT id,position::text AS event,ms,client,count(*) OVER () AS total,1 AS clients
FROM starts WHERE newest-ms < %(window_ms)s ORDER BY position LIMIT %(limit)s OFFSET %(offset)s
""")

DELIVERY_COUNTS = {
    "total-messages-delivered",
    "total-messages-delivered-increase",
    "client-messages-delivered",
    "message-type-clients",
    "message-type-clients-increase",
}


def alert_list(db, params, limit=PAGE):
    values = filters(params, limit)
    values["signature"] = params.get("signature", "")
    values["number"] = values["q"].lower().removeprefix("alert ").removeprefix("#")
    query = BY_SIGNATURE if params.get("group") == "signature" else ALERT_ROWS
    return pinned_page(db, query, values)


def observation(db, alert):
    payload = alert["payload"]
    key = {"id": alert["id"], "mid": payload.get("msgId"), "alert": int(alert["event"])}
    if key["mid"] is None:
        return db.execute(
            """
          SELECT conversation_id AS id, position::text AS event, occurred_at_ms AS ms,
                 payload->'client' AS client
          FROM events WHERE conversation_id=%(id)s AND payload->>'type'='conversation.started'
            AND position<%(alert)s ORDER BY position LIMIT 1
        """,
            key,
        ).fetchone(), None
    found = db.execute(OBSERVATION, key).fetchall()
    if not found:
        return None, "No matching message was recorded."
    if found[0]["uses"] != 1:
        return None, "Several messages share this ID. The alert does not identify a delivery."
    return found[0], None


def definition(text):
    if not text:
        return None
    try:
        value = json.loads(text)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def window_query(alert, signature):
    payload = alert["payload"]
    kind = signature.get("type")
    if (
        kind == "client-conversations-started"
        and not payload.get("msgId")
        and payload.get("client")
    ):
        return STARTS
    if kind not in DELIVERY_COUNTS or not alert["observation"].get("delivered"):
        return None
    if not payload.get("messageType") or payload["messageType"] != signature.get("messageType"):
        return None
    # A declared say type can trigger monitoring without a recorded inference run.
    if payload["messageType"] not in (alert["observation"]["message_types"] or []):
        return None
    if (kind == "client-messages-delivered") != bool(payload.get("client")):
        return None
    return MATCHES


def window(db, alert, params):
    signature = alert["definition"]
    query = window_query(alert, signature)
    hours = signature.get("windowHours")
    if not query or not isinstance(hours, (float, int)) or not math.isfinite(hours) or hours <= 0:
        return None
    payload = alert["payload"]
    item = alert["observation"]
    at = item.get("delivered_at", item["ms"])
    message_type = payload.get("messageType")
    window_ms = math.ceil(hours * 3_600_000)
    values = {
        "window_ms": window_ms,
        "low": max(-1, at - window_ms),
        "anchor": int(item.get("delivered", item["event"])),
        "alert": int(alert["event"]),
        "client": json.dumps(payload["client"]) if payload.get("client") else None,
        "type_filter": json.dumps([message_type]),
        "offset": number(params, "offset", 0),
        "limit": PAGE,
    }
    result = page(db, query, values)
    result["clients"] = result["items"][0]["clients"] if result["items"] else 0
    return dict(result, low=values["low"], high=at, starts=query == STARTS)


def evidence(db, params):
    alert = db.execute(
        """
      SELECT position::text AS event, conversation_id AS id, occurred_at_ms AS ms, payload
      FROM events WHERE position=%s AND payload->>'type'='monitoring.alert'
    """,
        (number(params, "event", 0),),
    ).fetchone()
    if not alert or (params.get("id") and params["id"] != alert["id"]):
        raise HTTPException(404, "Alert not found.")
    payload = alert["payload"]
    name = payload.get("signature")
    if not name:
        raise HTTPException(404, "Alert signature not recorded.")
    alert["observation"], alert["issue"] = observation(db, alert)
    revision = history.published(db, alert["ms"], "signatures/" + name + ".json")
    alert["definition"] = definition(revision.pop("signature")) if revision else None
    alert["published"] = revision
    alert["window"] = None
    if alert["definition"] and alert["observation"]:
        alert["window"] = window(db, alert, params)
    alert["neighbors"] = db.execute(
        """
      SELECT max(position) FILTER (WHERE position<%(event)s)::text AS previous,
             min(position) FILTER (WHERE position>%(event)s)::text AS next, count(*) AS total
      FROM events WHERE payload->>'type'='monitoring.alert' AND payload->>'signature'=%(name)s
    """,
        {"event": int(alert["event"]), "name": name},
    ).fetchone()
    return alert
