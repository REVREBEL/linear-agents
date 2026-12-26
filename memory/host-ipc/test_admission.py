"""Operator pin must match canonical accepted job ledger and task payload."""
import hashlib
import datetime
import json
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch
import admission


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="abr59-ledger-")
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)/"repo"
        self.root.mkdir()
        self.ledger = pathlib.Path(self.tmp.name)/"ledger"
        self.ledger.mkdir()
        self.jobkey = "qwen:delivery"
        self.scope = {"tenantId":"tenant","agentId":"qwen",
                      "repositoryId":"REVREBEL/linear-agents","issueId":"ABR-59"}
        self.task = self.root/".linear-agent/projects/demo/inbox/delivery.json"
        self.task.parent.mkdir(parents=True)
        self.task.write_text(json.dumps({"organizationId":"tenant","issueId":"ABR-59",
                                        "agentSessionId":"session"}))
        self.state = {"key":self.jobkey,"agent":"qwen","deliveryId":"delivery",
                      "jobId":"delivery","issueId":"ABR-59","state":"completed",
                      "repositoryRoot":str(self.root),"taskFile":str(self.task),
                      "agentSessionId":"session"}
        self.record = {"jobKey":self.jobkey,
                       "trustedJob":{"jobId":"delivery","scope":self.scope}}
        self.manifest = {"ledgerRoot":str(self.ledger),
                         "repositories":{str(self.root):"REVREBEL/linear-agents"}}
        entry = self.ledger/hashlib.sha256(self.jobkey.encode()).hexdigest()
        entry.mkdir()
        self.statefile = entry/"state.json"
        self.save()
        patcher = patch.object(admission,"LEDGER",str(self.ledger))
        patcher.start()
        self.addCleanup(patcher.stop)

    def save(self):
        self.statefile.write_text(json.dumps(self.state))

    def test_mock_source_exact_runtime_envelope(self):
        delivery = "a" * 64
        session = "539c1b56-0f21-442a-8252-e648c3a0cc90"
        key = "mock:" + delivery
        scope = {**self.scope, "agentId": "mock"}
        pin = {"jobKey": key, "trustedJob": {"jobId": delivery, "scope": scope}}
        filename = self.ledger.parent / "mock" / (delivery + ".json")
        filename.parent.mkdir()
        state = {**self.state, "key": key, "agent": "mock", "jobId": delivery,
                 "deliveryId": delivery, "taskFile": str(filename),
                 "state": "awaiting_external", "agentSessionId": session}
        statefile = self.ledger / hashlib.sha256(key.encode()).hexdigest() / "state.json"
        statefile.parent.mkdir()
        task = {"organizationId": "tenant", "issueId": "ABR-59", "agentSessionId": session}
        statefile.write_text(json.dumps(state))
        filename.write_text(json.dumps(task))
        self.assertTrue(admission.admitted_job(self.manifest, pin))
        for change in ({"taskFile": str(self.task)}, {"taskFile": str(filename) + ".other"},
                       {"deliveryId": "../bad"}, {"agentSessionId": None}, {"repositoryRoot": "/tmp/unknown"}):
            statefile.write_text(json.dumps({**state, **change}))
            self.assertFalse(admission.admitted_job(self.manifest, pin))
        statefile.write_text(json.dumps(state))
        for change in ({"agentSessionId": None}, {"agentSessionId": "foreign"},
                       {"issueId": "foreign"}, {"organizationId": "foreign"}):
            filename.write_text(json.dumps({**task, **change}))
            self.assertFalse(admission.admitted_job(self.manifest, pin))

    def test_followon_receiver_has_its_own_canonical_admission(self):
        scope=self.scope
        self.assertTrue(admission.admitted_receiver(self.manifest,self.jobkey,scope))
        self.assertFalse(admission.admitted_receiver(self.manifest,"qwen:unknown",scope))
        for name,value in (("tenantId","foreign"),("agentId","chatgpt"),
                           ("repositoryId","other/repo"),("issueId","ABR-60")):
            with self.subTest(field=name):
                self.assertFalse(admission.admitted_receiver(
                    self.manifest,self.jobkey,{**scope,name:value}))
        for field,value in (("state","failed"),("issueId","ABR-60"),
                            ("repositoryRoot","/tmp/foreign"),("deliveryId","forged")):
            with self.subTest(field=field):
                original=self.state[field]
                self.state[field]=value;self.save()
                self.assertFalse(admission.admitted_receiver(self.manifest,self.jobkey,scope))
                self.state[field]=original;self.save()
        self.task.write_text(json.dumps({"organizationId":"foreign",
                                         "issueId":"ABR-59","agentSessionId":"session"}))
        self.assertFalse(admission.admitted_receiver(self.manifest,self.jobkey,scope))



    def test_receiver_scope_is_derived_from_canonical_task_and_ledger(self):
        derived=admission.admitted_receiver_scope(self.manifest,self.jobkey,str(self.root))
        self.assertEqual(derived,self.scope)
        self.assertIsNone(admission.admitted_receiver_scope(self.manifest,self.jobkey,"/tmp/foreign"))
        self.assertIsNone(admission.admitted_receiver_scope(self.manifest,"qwen:unknown",str(self.root)))
        for field,value in (("organizationId","foreign"),("issueId","ABR-60")):
            task=json.loads(self.task.read_text());task[field]=value
            self.task.write_text(json.dumps(task))
            derived=admission.admitted_receiver_scope(self.manifest,self.jobkey,str(self.root))
            if field=="organizationId":
                self.assertEqual(derived["tenantId"],"foreign")
            else:
                self.assertIsNone(derived)
            task[field]="tenant" if field=="organizationId" else "ABR-59"
            self.task.write_text(json.dumps(task))
        for field,value in (("state","failed"),("agent","forged"),("issueId","ABR-60")):
            old=self.state[field];self.state[field]=value;self.save()
            self.assertIsNone(admission.admitted_receiver_scope(self.manifest,self.jobkey,str(self.root)))
            self.state[field]=old;self.save()

    def test_human_review_source_and_fresh_receiver_not_cli_job(self):
        user="11111111-1111-4111-8111-111111111111"
        comment="22222222-2222-4222-8222-222222222222"
        project="33333333-3333-4333-8333-333333333333"
        scope={**self.scope,"agentId":"chatgpt"}
        rid="a"*64
        key="chatgpt-review:"+rid
        timestamp=datetime.datetime.now(datetime.timezone.utc).isoformat()
        manifest={**self.manifest,"reviewer":{"linearUserId":user,"githubLogin":"reviewer"}}
        task={"reviewId":rid,"role":"chatgpt-user-review","state":"reviewed",
              "repository":scope["repositoryId"],"originalIssueId":scope["issueId"],"reviewer":user,"number":9,"summary":"verified",
              "prUrl":"https://github.com/"+scope["repositoryId"]+"/pull/9",
              "headSha":"b"*40,"projectIds":[project],"claimedAt":timestamp,
              "reviewSession":{"version":1,"jobKey":key,"linearUserId":user,
                "proofCommentId":comment,"challengeDigest":"c"*64,"projectId":project,
                "scope":scope,"repositoryRoot":str(self.root),"headSha":"b"*40},
              "delivery":{"githubReviewId":8,"githubReviewedCommit":"b"*40,
                "githubReviewer":"reviewer","verifiedAt":timestamp,"githubSubmittedAt":timestamp},
              "completionProof":{"linearUserId":user,"commentId":project,"challengeDigest":"d"*64,
                "payloadDigest":hashlib.sha256(b'{"status":"reviewed","summary":"verified","githubReviewId":8}').hexdigest()}}
        pin={"jobKey":key,"trustedJob":{"jobId":rid,"scope":scope,"prNumber":9,"headSha":"b"*40}}
        inbox=self.ledger.parent/"github-events/review-inbox"
        inbox.mkdir(parents=True)
        file=inbox/(rid+".json")
        file.write_text(json.dumps(task))
        self.assertTrue(admission.admitted_job(manifest,pin))
        self.assertFalse(admission.admitted_receiver(manifest,key,scope))
        self.assertFalse(admission.admitted_job(self.manifest,pin))
        self.assertFalse(admission.admitted_job(manifest,{**pin,"jobKey":"chatgpt-cli:fake"}))
        task["state"]="claimed"
        file.write_text(json.dumps(task))
        self.assertFalse(admission.admitted_job(manifest,pin))
        self.assertTrue(admission.admitted_receiver(manifest,key,scope))
        for field,foreign in (("tenantId","other"),("issueId","other"),("agentId","chatgpt-cli"),("repositoryId","other/repo")):
            self.assertFalse(admission.admitted_receiver(manifest,key,{**scope,field:foreign}))
        task["claimedAt"]="2000-01-01T00:00:00Z"
        file.write_text(json.dumps(task))
        self.assertFalse(admission.admitted_receiver(manifest,key,scope))
        task["claimedAt"]=timestamp
        task["reviewSession"]["linearUserId"]=project
        file.write_text(json.dumps(task))
        self.assertFalse(admission.admitted_receiver(manifest,key,scope))

    def test_real_admitted_job_and_foreign_agent_or_failed_job(self):
        self.assertTrue(admission.admitted_job(self.manifest,self.record))
        for attr,value in [("agent","other"),("state","failed"),("jobId","foreign"),
                           ("repositoryRoot","/tmp/foreign"),("issueId","ABR-60")]:
            original = self.state[attr]
            self.state[attr] = value
            self.save()
            self.assertFalse(admission.admitted_job(self.manifest,self.record))
            self.state[attr] = original
        self.save()
        self.task.write_text(json.dumps({"organizationId":"other","issueId":"ABR-59",
                                         "agentSessionId":"session"}))
        self.assertFalse(admission.admitted_job(self.manifest,self.record))


if __name__=="__main__":
    unittest.main()
