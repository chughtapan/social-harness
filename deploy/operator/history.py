"""Read published deployment files independently of the running server's status."""

import difflib

from starlette.exceptions import HTTPException

from activity import PAGE, number


def available(db):
    return db.execute("SELECT to_regclass('sharness_revisions') AS t").fetchone()["t"] is not None


def published_revision(db):
    """Return the ID of the most recently saved revision, or None if there is none."""
    if not available(db):
        return None
    row = db.execute("SELECT max(revision)::text AS revision FROM sharness_revisions").fetchone()
    return row["revision"]


def published(db, timestamp, signature):
    """The publication clock cannot establish when a reload finished."""
    if not available(db):
        return None
    return db.execute(
        """
      SELECT revision::text, created_at_ms AS timestamp, files->>%s AS signature
      FROM sharness_revisions r WHERE created_at_ms<=%s ORDER BY r.revision DESC LIMIT 1
    """,
        (signature, timestamp),
    ).fetchone()


def files_at(db, revision):
    if not revision:
        return {}
    row = db.execute(
        "SELECT files FROM sharness_revisions WHERE revision=%s", (revision,)
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Revision not found.")
    return row["files"]


def configuration(db, params=None):
    detail = params is not None
    params = params or {}
    groups = {"norms": [], "rules": [], "signatures": []}
    config = {
        **groups,
        "revision": None,
        "status": None,
        "history": [],
        "selected": None,
    }
    if not available(db):
        return config
    rows = db.execute("""
      SELECT revision::text, parent::text, note, created_at_ms AS timestamp
      FROM sharness_revisions r ORDER BY r.revision DESC
    """).fetchall()
    if not rows:
        return config
    current = rows[0]["revision"]
    selected = str(number(params, "revision", int(current)))
    files = files_at(db, selected)
    for path, text in sorted(files.items()):
        group, _, name = path.partition("/")
        if group in groups:
            groups[group].append({"name": name, "text": text})
    config.update(
        revision=current,
        status="Published",
        selected=selected,
        history=rows if detail else rows[:PAGE],
    )
    if detail:
        parent = next(row["parent"] for row in rows if row["revision"] == selected)
        compare = str(number(params, "compare", 0)) if params.get("compare") else parent
        config.update(compare=compare, changes=changes(files_at(db, compare), files))
    return config


def changes(before, after):
    result = []
    for path in sorted(before.keys() | after.keys()):
        if before.get(path) == after.get(path):
            continue
        old = before.get(path, "").splitlines(keepends=True)
        new = after.get(path, "").splitlines(keepends=True)
        status = "Added" if path not in before else "Removed" if path not in after else "Changed"
        lines = difflib.unified_diff(old, new, fromfile=path, tofile=path, lineterm="")
        result.append({"name": path, "status": status, "lines": list(lines)[2:]})
    return result


def at_message_events(db, conversation):
    """Return the last publication before each message event, separate from the event payload."""
    if not available(db):
        return {}
    rows = db.execute(
        """
      SELECT e.position::text, r.revision::text, r.created_at_ms AS timestamp
      FROM events e CROSS JOIN LATERAL (
        SELECT revision, created_at_ms FROM sharness_revisions
        WHERE created_at_ms <= e.occurred_at_ms ORDER BY revision DESC LIMIT 1
      ) r
      WHERE e.conversation_id=%s AND e.payload->>'type'='conversation.message-received'
    """,
        (conversation,),
    ).fetchall()
    return {r["position"]: {"revision": r["revision"], "timestamp": r["timestamp"]} for r in rows}
