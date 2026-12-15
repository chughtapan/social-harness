"""Turns IntellAgent's events into guest events: the scenario is the guest's goal, and the facts
are those of one client in the salon's seed, drawn uniformly with seed 20261215, since the salon
only serves accounts it has on file and its state is its seed on every run.

    python ground.py <intellagent-events.json> <guest-events.json>
"""

import json
import random
import sys
from pathlib import Path

SEED_DIR = Path("/home/user/arvin-social-harness/data/seed")


def main() -> None:
    events = json.loads(Path(sys.argv[1]).read_text())
    clients = json.loads((SEED_DIR / "clients.json").read_text())
    appointments = json.loads((SEED_DIR / "appointments.json").read_text())
    staff = {s["id"]: s for s in json.loads((SEED_DIR / "staff.json").read_text())}
    rng = random.Random(20261215)
    out = []
    for event in events:
        client = rng.choice(clients)
        own = [a for a in appointments if a["client_id"] == client["id"]]
        lines = [
            f"- appointment number {int(a['id'].split('_')[1])}: "
            f"{' + '.join(line['name'] for line in a['lines'])} with "
            f"{staff[a['staff_id']].get('name', a['staff_id'])}, {a['start']}, {a['status']}"
            for a in sorted(own, key=lambda a: a["start"])
        ]
        facts = (
            f"The guest is {client['first_name']} {client['last_name']}, a client of the salon. "
            f"The phone number the salon has on file for them is {client['phone']}; their email is "
            f"{client['email']} and their birthday {client['birthday']}.\n"
            + ("Their appointments at the salon, past and upcoming:\n" + "\n".join(lines) if lines
               else "They have no appointments at the salon, past or upcoming.")
            + "\nThe goal above was written without knowing these facts. Where a detail of the "
            "goal (a name, a date, an appointment, a history with the salon) disagrees with these "
            "facts, the facts are true and the goal is pursued as far as they allow; dates are "
            "taken relative to today."
        )
        out.append({"id": event["id"], "phone": client["phone"], "seed_client": client["id"],
                    "goal": event["scenario"], "facts": facts,
                    "challenge_level": event["challenge_level"]})
    Path(sys.argv[2]).write_text(json.dumps(out, indent=1))
    print(len(out), "guest events")


main()
