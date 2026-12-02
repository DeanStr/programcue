import json
from pathlib import Path
import sqlite3


def validate_reminder_audit_redaction(root: Path) -> None:
    migration = root / "migrations/0065_redact_historical_reminder_recipients.sql"
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for path in sorted(migration.parent.glob("*.sql")):
        if path == migration:
            break
        db.executescript(path.read_text())
    db.executescript("""
        INSERT INTO organisations (id, name, slug) VALUES ('org', 'Conference', 'conference');
        INSERT INTO events (id, organisation_id, name, slug, timezone, starts_at, ends_at, file_policy_json)
        VALUES ('event', 'org', 'Conference', 'conference', 'UTC', 100, 200,
                '{"headshotMaximumBytes":10485760,"slidesMaximumBytes":104857600,"supportingDocumentMaximumBytes":104857600,"videoMaximumBytes":1073741824}');
    """)
    metadata = {
        "version": 1, "runId": "run", "toolName": "propose_reminder_send",
        "preview": {"reminder": {"recipients": {
            "deliverable": [{"name": "Fixture speaker", "address": "speaker@example.invalid"}],
            "suppressed": [], "invalid": [{"name": "Fixture applicant"}],
        }}},
    }

    def insert(row_id: str, action: str, body: dict) -> None:
        db.execute("""INSERT INTO audit_events (
            id, organisation_id, event_id, actor_id, actor_kind, origin, action, entity_type,
            entity_id, correlation_id, metadata_version, metadata_json, created_at
        ) VALUES (?, 'org', 'event', 'agent', 'agent', 'admin_ui', ?, 'assistant_proposal',
                  ?, 'correlation', 1, ?, 1750000000)""", (row_id, action, row_id, json.dumps(body)))

    insert("legacy", "assistant.proposal.previewed", metadata)
    insert("other", "assistant.proposal.revised", metadata)
    insert("modern", "assistant.proposal.previewed", {"toolName": "propose_reminder_send", "snapshotOperationId": "op"})
    before = db.execute("SELECT * FROM audit_events ORDER BY id").fetchall()
    guards = db.execute("SELECT sql FROM sqlite_schema WHERE name IN ('audit_events_no_update','audit_events_no_delete') ORDER BY name").fetchall()
    transaction = "BEGIN;\n" + migration.read_text() + "\nCOMMIT;"
    db.execute("UPDATE events SET file_retention_hold_at = 1")
    db.commit()
    try:
        db.executescript(transaction)
    except sqlite3.IntegrityError as exc:
        assert "reminder_event_must_be_unheld" in str(exc)
        db.rollback()
    else:
        raise AssertionError("Redacted a reminder for an event on hold")
    assert db.execute("SELECT * FROM audit_events ORDER BY id").fetchall() == before
    db.execute("UPDATE events SET file_retention_hold_at = NULL")
    db.commit()
    for _ in range(2):
        db.executescript(transaction)
        rows = db.execute("SELECT * FROM audit_events ORDER BY id")
        columns = [column[0] for column in rows.description]
        after = rows.fetchall()
        assert len(after) == len(before)
        for original, redacted in zip(before, after):
            if original[columns.index("id")] != "legacy":
                assert original == redacted
                continue
            for idx, column in enumerate(columns):
                if column != "metadata_json":
                    assert redacted[idx] == original[idx]
            assert json.loads(redacted[columns.index("metadata_json")]) == {
                "version": 1, "runId": "run", "toolName": "propose_reminder_send",
                "snapshotOperationId": None, "redactionReason": "historical_reminder_recipients",
                "deliverable": 1, "suppressed": 0, "invalid": 1,
            }
    assert db.execute("SELECT sql FROM sqlite_schema WHERE name IN ('audit_events_no_update','audit_events_no_delete') ORDER BY name").fetchall() == guards
    for statement in ("UPDATE audit_events SET metadata_json = '{}'", "DELETE FROM audit_events"):
        try:
            db.execute(statement)
        except sqlite3.IntegrityError as exc:
            assert "append-only" in str(exc)
        else:
            raise AssertionError("Audit history was mutable after redaction")
    db.close()
