import json
import unittest
from unittest.mock import patch

import production


class TestProduction(unittest.TestCase):
    def setUp(self):
        production.SETTINGS = {"project": "7", "installation": "app"}
        self.incident = {"issue": "19", "project": "7", "installation": "app",
                         "observed": "2026-01-01T00:00:00Z", "kind": "created"}
        self.message = {"eventId": "key", "data": self.incident}
        self.event = {"groupID": "19", "projectID": "7", "eventID": "a" * 32,
                      "dateCreated": self.incident["observed"],
                      "tags": [{"key": "environment", "value": "production"}],
                      "metadata": {"type": "KeyError", "extra": "private"}}

    def test_production_binds_the_occurrence_and_minimizes_the_prompt(self):
        for kind, index in [("created", "oldest"), ("regressed", "latest")]:
            with patch.object(production, "read", return_value=self.event) as read:
                self.incident["kind"] = kind
                result = json.loads(production.process(self.message))
                read.assert_called_once_with(f"issues/19/events/{index}/")
                self.assertEqual(result["eventId"], "key")
                self.assertEqual(result["data"]["evidence"]["exception"], {"type": "KeyError"})
                self.assertEqual(result["data"]["evidence"]["status"], "production")

    def test_regression_does_not_substitute_a_later_production_occurrence(self):
        self.incident["kind"] = "regressed"
        self.event["dateCreated"] = "2026-01-01T00:00:02Z"
        with patch.object(production, "read", return_value=self.event):
            self.assertEqual(production.evidence(self.incident), {"status": "occurrence-changed"})

    def test_staging_is_filtered_and_an_outage_is_visible(self):
        self.event["tags"][0]["value"] = "staging"
        with patch.object(production, "read", return_value=self.event):
            self.assertEqual(production.process(self.message), "[SILENT]")
        with patch.object(production, "read", side_effect=OSError("credential")):
            result = production.process(self.message)
            self.assertNotIn("credential", result)
            self.assertEqual(json.loads(result)["data"]["evidence"]["status"], "unavailable")

    def test_ambiguous_or_changed_evidence_is_never_treated_as_production(self):
        for problem in [{"groupID": "20"}, {"projectID": "77"}, {"tags": []},
                        {"dateCreated": "2026-01-03T00:00:00Z"}]:
            with patch.object(production, "read", return_value={**self.event, **problem}):
                result = production.evidence(self.incident)
                self.assertNotEqual(result["status"], "production")
        with patch.object(production, "read") as read:
            self.incident["installation"] = "unrelated"
            self.assertEqual(production.evidence(self.incident)["status"], "scope-mismatch")
            read.assert_not_called()


if __name__ == "__main__":
    unittest.main()
