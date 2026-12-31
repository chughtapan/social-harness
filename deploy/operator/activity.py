"""Query the recorded message lifecycle without changing the event store."""

import json

from psycopg.sql import SQL
from starlette.exceptions import HTTPException

PAGE = 50
MAX_CURSOR = 2**63 - 1
END = 253402300799999

# The same ID may be used again. Attribute the firewall result and delivery only up to
# the next message event. Inference identifies its exact delivery even when it arrives later.
MESSAGES = SQL("""
WITH message_events AS (
  SELECT position AS pos, conversation_id AS id, occurred_at_ms AS ms,
         payload->'client' AS client, payload->'message' AS msg,
         payload#>>'{message,fields,norm}'='message'
           AND payload#>>'{message,fields,type}'='say' AS say,
         payload#>>'{message,id}' AS mid, lead(position) OVER messages AS following,
         count(*) OVER (PARTITION BY conversation_id,payload#>>'{message,id}') AS uses
  FROM events WHERE payload->>'type'='conversation.message-received'
  WINDOW messages AS (PARTITION BY conversation_id,payload#>>'{message,id}' ORDER BY position)
), alerts AS (
  SELECT conversation_id AS id, payload->>'msgId' AS mid,
         array_agg(position::text ORDER BY position) AS alert_ids
  FROM events WHERE payload->>'type'='monitoring.alert' AND payload ? 'msgId'
  GROUP BY conversation_id,payload->>'msgId'
), checks AS (
  SELECT DISTINCT ON (conversation_id, payload->>'messageCursor')
         conversation_id AS id, payload->>'messageCursor' AS cursor,
         position AS run, payload->'messageTypes' AS types
  FROM events WHERE payload->>'type'='monitoring.type-inference-run'
  ORDER BY conversation_id, payload->>'messageCursor', position
), lifecycle AS (
  SELECT r.pos, r.id, r.ms, r.client, r.mid, r.uses, r.say, a.alert_ids,
         CASE WHEN r.msg->>'sender'='server' THEN 'server' ELSE 'client' END AS sender,
         f.position AS firewall_event, f.payload->>'type' AS result,
         f.payload->'feedback' AS feedback,
         d.position AS delivered, d.occurred_at_ms AS delivered_at,
         i.run,
         CASE WHEN r.say THEN i.types
              WHEN jsonb_typeof(r.msg#>'{fields,norm}')='string'
               AND jsonb_typeof(r.msg#>'{fields,type}')='string'
               AND r.msg#>>'{fields,norm}'<>'' AND r.msg#>>'{fields,type}'<>''
              THEN jsonb_build_array(jsonb_build_object(
                'norm',r.msg#>>'{fields,norm}','type',r.msg#>>'{fields,type}'))
         END AS message_types,
         CASE WHEN NOT r.say AND length(r.msg#>>'{fields}')<=320
              THEN r.msg->'fields' END AS structured,
         CASE WHEN r.say THEN r.msg#>>'{fields,text}' ELSE r.msg#>>'{fields}' END AS body
  FROM message_events r
  LEFT JOIN events f ON f.conversation_id=r.id AND f.payload->>'msgId'=r.mid
    AND f.payload->>'type' IN ('firewall.allowed','firewall.blocked')
    AND f.position>r.pos AND (r.following IS NULL OR f.position<r.following)
  LEFT JOIN events d ON d.conversation_id=r.id AND d.payload#>>'{message,id}'=r.mid
    AND d.payload->>'type'='conversation.message-delivered'
    AND d.position>r.pos AND (r.following IS NULL OR d.position<r.following)
  LEFT JOIN checks i ON r.say AND i.id=d.conversation_id AND i.cursor=d.position::text
  LEFT JOIN alerts a ON a.id=r.id AND a.mid=r.mid AND r.uses=1
), messages AS (
  SELECT *, CASE WHEN jsonb_array_length(message_types)>0 THEN 'typed'
                 WHEN run IS NOT NULL THEN 'empty'
                 WHEN say AND delivered IS NOT NULL THEN 'absent'
                 WHEN say THEN 'undelivered'
                 ELSE 'untyped' END AS type_status
  FROM lifecycle
)
""")

# The selected interval applies to message event times. Later observations stay with their message.
SELECTION = MESSAGES + SQL("""
, selected AS (
  SELECT *, CASE WHEN %(q)s='' OR length(body)<=180
           OR strpos(lower(body),lower(%(q)s))<=120 THEN 0
      ELSE strpos(lower(body),lower(%(q)s))-60 END AS preview_start FROM messages m
  WHERE ms >= %(start)s AND ms < %(end)s AND pos <= %(through)s
    AND (%(after_delivery)s=0 OR delivered>%(after_delivery)s)
    AND (%(client)s::jsonb IS NULL OR client=%(client)s::jsonb)
    AND (%(id)s='' OR id=%(id)s)
    AND (%(sender)s='' OR sender=%(sender)s)
    AND (%(result)s='' OR result=%(result)s
      OR (%(result)s='unknown' AND result IS NULL))
    AND (%(delivery)s='' OR (%(delivery)s='yes')=(delivered IS NOT NULL))
    AND (%(alerts)s='' OR (%(alerts)s='yes')=(alert_ids IS NOT NULL))
    AND CASE %(run)s
      WHEN 'recorded' THEN run IS NOT NULL
      WHEN 'matched' THEN run IS NOT NULL AND type_status='typed'
      ELSE %(run)s='' OR type_status=%(run)s END
    AND (%(kind)s='' OR message_types @> %(type_filter)s::jsonb)
    AND (%(q)s=''
      OR strpos(lower(concat_ws(' ',id,mid,client::text,body,feedback::text)),lower(%(q)s))>0
      OR EXISTS (
        SELECT FROM jsonb_array_elements(message_types) t
        WHERE strpos(lower((t->>'norm') || ' / ' || (t->>'type')),lower(%(q)s))>0
           OR strpos(lower((t->>'norm') || '.' || (t->>'type')),lower(%(q)s))>0))
)
""")
PREVIEW = SQL("""
  pos::text AS event, id, mid, ms, client, sender, result, feedback, alert_ids, structured,
  delivered::text, delivered_at, run::text, message_types, type_status
""")

MESSAGE_LIST = (
    SELECTION
    + SQL("""
SELECT count(*) OVER () AS total, """)
    + PREVIEW
    + SQL(""",
       substr(body,preview_start+1,320) AS body, preview_start>0 AS has_prefix,
       length(body)>preview_start+320 AS shortened
FROM selected ORDER BY pos DESC LIMIT %(limit)s OFFSET %(offset)s
""")
)

CONVERSATION_LIST = SELECTION + SQL("""
, grouped AS (
  SELECT id, count(*) AS received,
         count(*) FILTER (WHERE result='firewall.blocked') AS blocked,
         count(*) FILTER (WHERE sender='server') AS replies,
         count(*) FILTER (WHERE type_status='typed') AS typed,
         min(pos) AS first, max(pos) AS last, min(ms) AS started, max(ms) AS latest
  FROM selected GROUP BY id
), activity AS (
  SELECT conversation_id, count(*) FILTER (WHERE payload->>'type'='monitoring.alert') AS alerts,
         bool_or(payload->>'type'='conversation.closed') AS closed
  FROM events WHERE payload->>'type' IN ('monitoring.alert','conversation.closed')
  GROUP BY conversation_id
)
SELECT count(*) OVER () AS total, g.id, g.received, g.typed, g.blocked, g.replies,
       g.started, g.latest, s.client, s.sender, s.pos::text AS event, s.structured,
       substr(s.body,s.preview_start+1,180) AS body, s.preview_start>0 AS has_prefix,
       length(s.body)>s.preview_start+180 AS shortened,
       coalesce(a.alerts,0) AS alerts, coalesce(a.closed,false) AS closed
FROM grouped g JOIN selected s ON s.pos=g.first
LEFT JOIN activity a ON a.conversation_id=g.id
ORDER BY g.last DESC LIMIT %(limit)s OFFSET %(offset)s
""")

CLIENT_LIST = SELECTION + SQL("""
SELECT count(*) OVER () AS total, client, count(DISTINCT id) AS conversations,
       count(*) AS received, count(*) FILTER (WHERE sender='server') AS replies,
       count(*) FILTER (WHERE result='firewall.blocked') AS blocked, count(run) AS runs,
       count(*) FILTER (WHERE alert_ids IS NOT NULL) AS alerted, min(ms) AS first, max(ms) AS latest
FROM selected GROUP BY client ORDER BY received DESC, max(pos) DESC
LIMIT %(limit)s OFFSET %(offset)s
""")

# One message event can match multiple types. Count it once before expanding its types.
TYPE_LIST = SELECTION + SQL("""
, coverage AS (
  SELECT count(*) AS messages,
         count(*) FILTER (WHERE type_status='typed') AS typed,
         count(*) FILTER (WHERE type_status='empty') AS empty,
         count(*) FILTER (WHERE type_status='absent') AS absent,
         count(*) FILTER (WHERE type_status='undelivered') AS undelivered,
         count(*) FILTER (WHERE type_status='untyped') AS untyped
  FROM selected
), types AS (
  SELECT t->>'norm' AS norm, t->>'type' AS kind, count(DISTINCT pos) AS received,
         count(DISTINCT client) AS clients, count(DISTINCT id) AS conversations,
         count(DISTINCT pos) FILTER (WHERE sender='server') AS replies, max(ms) AS latest
  FROM selected CROSS JOIN LATERAL jsonb_array_elements(message_types) AS t
  WHERE %(kind)s='' OR (t->>'norm'=%(norm)s AND t->>'type'=%(kind)s)
  GROUP BY t->>'norm',t->>'type'
)
SELECT count(kind) OVER () AS total, types.*, row_to_json(coverage) AS coverage
FROM coverage LEFT JOIN types ON true
ORDER BY received DESC, norm, kind LIMIT %(limit)s OFFSET %(offset)s
""")

# Restrict an event drill-down to the stored events linked to matching message events.
LINKED = SELECTION + SQL("""
, linked AS (
  SELECT unnest(ARRAY[pos,firewall_event,delivered,run] || alert_ids::bigint[]) AS position
  FROM selected
)
""")
EVENT_LIST = SQL("""
SELECT count(*) OVER () AS total, position::text AS event, conversation_id AS id,
       occurred_at_ms AS ms, payload->>'type' AS kind,
       coalesce(payload->>'msgId', payload#>>'{message,id}') AS mid,
       payload->'client' AS client, payload->>'signature' AS signature,
       payload->'messageTypes' AS inferred, payload->'feedback' AS feedback,
       CASE WHEN NOT m.say
              AND length(payload#>>'{message,fields}')<=320
            THEN payload#>'{message,fields}' END AS structured,
       left(CASE WHEN m.say THEN payload#>>'{message,fields,text}'
                 ELSE coalesce(payload#>>'{message,fields}',payload->>'reason',
                               payload->>'feedback',payload->>'messageTypes') END,200) AS body
FROM events
CROSS JOIN LATERAL (
  SELECT payload#>>'{message,fields,norm}'='message'
     AND payload#>>'{message,fields,type}'='say' AS say
) m
WHERE position <= %(through)s
  AND (%(event_q)s='' OR strpos(lower(conversation_id),lower(%(event_q)s))>0
       OR position::text=%(number)s OR strpos(lower(payload::text),lower(%(event_q)s))>0)
  AND (%(id)s='' OR conversation_id=%(id)s)
  AND (%(client)s::jsonb IS NULL OR EXISTS (
    SELECT FROM events start_event WHERE start_event.conversation_id=events.conversation_id
      AND start_event.payload->>'type'='conversation.started'
      AND start_event.payload->'client'=%(client)s::jsonb))
  AND (%(event)s='' OR payload->>'type'=%(event)s)
""")
EVENT_ORDER = SQL("""
ORDER BY (position::text=%(number)s) DESC, position DESC LIMIT %(limit)s OFFSET %(offset)s
""")
LINKED_EVENTS = (
    LINKED + EVENT_LIST + SQL(" AND position IN (SELECT position FROM linked)") + EVENT_ORDER
)
EVENTS_BY_TIME = (
    EVENT_LIST + SQL(" AND occurred_at_ms >= %(start)s AND occurred_at_ms < %(end)s") + EVENT_ORDER
)

GROUPS = {
    "messages": MESSAGE_LIST,
    "clients": CLIENT_LIST,
    "conversations": CONVERSATION_LIST,
    "types": TYPE_LIST,
    "events": EVENTS_BY_TIME,
}


def number(params, key, default):
    raw = params.get(key, "")
    if not raw:
        return default
    if (
        not raw.isascii()
        or not raw.isdecimal()
        or len(raw) > len(str(MAX_CURSOR))
        or int(raw) > MAX_CURSOR
    ):
        raise HTTPException(400, f"Invalid {key}.")
    return int(raw)


def interval(params):
    start = number(params, "start", 0)
    end = number(params, "end", END)
    if end <= start or end > END:
        raise HTTPException(400, "Select a start time earlier than the end time.")
    return {"start": start, "end": end}


def filters(params, limit=PAGE):
    keys = ("q", "sender", "result", "delivery", "alerts", "run", "norm", "kind", "event")
    values = {key: params.get(key, "") for key in keys}
    values["q"] = values["q"].strip()
    client = params.get("client") or None
    if client:
        try:
            decoded = json.loads(client)
        except (ValueError, RecursionError) as error:
            raise HTTPException(400, "Invalid Client Agent.") from error
        if not isinstance(decoded, dict):
            raise HTTPException(400, "Invalid Client Agent.")
    return {
        **values,
        **interval(params),
        "id": params.get("conversation", ""),
        "through": number(params, "through", MAX_CURSOR),
        "after_delivery": number(params, "after", 0),
        "limit": 1 if params.get("prior") else limit,
        "offset": number(params, "offset", 0),
        "type_filter": json.dumps([{"norm": values["norm"], "type": values["kind"]}]),
        "client": client,
    }


def page(db, query, values):
    rows = db.execute(query, values).fetchall()
    if not rows and values["offset"]:
        values["offset"] = 0
        rows = db.execute(query, values).fetchall()
    total = rows[0]["total"] if rows else 0
    return {"items": rows, "total": total, "offset": values["offset"], "limit": values["limit"]}


def pinned_page(db, query, values):
    """Keep newer event positions out of subsequent pages."""
    if values["through"] == MAX_CURSOR:
        values["through"] = db.execute(
            "SELECT coalesce(max(position),0) AS last FROM events"
        ).fetchone()["last"]
    result = page(db, query, values)
    result["through"] = str(values["through"])
    return result


def explore(db, params, limit=PAGE):
    group = params.get("group", "messages")
    if group not in GROUPS:
        raise HTTPException(400, "Unknown group.")
    values = filters(params, limit)
    query = GROUPS[group]
    if group == "events":
        values["event_q"] = values["q"]
        values["number"] = values["event_q"].lower().removeprefix("event ").removeprefix("#")
        values["q"] = params.get("messageQ", "")
        scope = ("q", "sender", "result", "delivery", "alerts", "run", "kind", "after_delivery")
        if any(values[key] for key in scope):
            query = LINKED_EVENTS
    result = pinned_page(db, query, values)
    if params.get("prior"):
        return {"total": result["total"]}
    if group == "types" and result["items"]:
        result["coverage"] = result["items"][0]["coverage"]
        if not result["total"]:
            result["items"] = []
        for row in result["items"]:
            del row["coverage"]
    if values["after_delivery"]:
        delivery = db.execute(
            "SELECT occurred_at_ms FROM events WHERE position=%s "
            "AND payload->>'type'='conversation.message-delivered'",
            (values["after_delivery"],),
        ).fetchone()
        if not delivery:
            raise HTTPException(400, "Delivery not found.")
        result["afterAt"] = delivery["occurred_at_ms"]
    if group == "events":
        result["linked"] = query is LINKED_EVENTS
        result["events"] = [
            row["kind"]
            for row in db.execute(
                "SELECT DISTINCT payload->>'type' AS kind FROM events ORDER BY kind"
            )
        ]
    return result


# Aggregate on the server. Empty intervals remain empty on the same clock as the alerts.
BINS = 72
SUMMARY = SELECTION + SQL("""
, raised AS (
  SELECT occurred_at_ms AS ms FROM events WHERE payload->>'type'='monitoring.alert'
    AND occurred_at_ms >= %(start)s AND occurred_at_ms < %(end)s
), observations AS (
  SELECT ms, sender AS lane FROM selected
  UNION ALL SELECT ms, 'blocked' FROM selected WHERE result='firewall.blocked'
  UNION ALL SELECT ms, 'alerts' FROM raised
), extent AS (
  SELECT coalesce(nullif(%(start)s,0), min(ms)) AS low,
         coalesce(nullif(%(end)s,%(max_end)s), max(ms)+1) AS high
  FROM observations
), scale AS (
  SELECT low,high,greatest(1,(high-low+%(bins)s-1)/%(bins)s) AS step FROM extent
), counts AS (
  SELECT (ms-low)/step AS bin, lane, count(*) AS n
  FROM observations CROSS JOIN scale GROUP BY bin,lane
)
SELECT count(*) AS received, count(DISTINCT client) AS clients,
  count(DISTINCT id) AS conversations, max(ms) AS last,
  count(delivered) AS delivered, count(*) FILTER (WHERE result='firewall.allowed') AS allowed,
  count(*) FILTER (WHERE result='firewall.blocked') AS blocked,
  count(*) FILTER (WHERE result IS NULL) AS unchecked,
  count(run) AS runs,
  count(*) FILTER (WHERE sender='server') AS replies,
  (SELECT count(*) FROM raised) AS alerts,
  (SELECT max(ms) FROM observations) AS latest,
  (SELECT row_to_json(scale) FROM scale) AS scale,
  (SELECT json_agg(counts) FROM counts) AS bins
FROM selected
""")


def summary(db, params):
    values = filters(params)
    values.update(max_end=END, bins=BINS)
    return db.execute(SUMMARY, values).fetchone()
