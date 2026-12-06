# -*- coding: utf-8 -*-
"""
Comprehensive end-to-end verification of local Cloudflare Worker + D1 APIs.
"""
import json
import os
import sys
import urllib.error
import urllib.request

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

BASE = "http://127.0.0.1:8788"
ADMIN_KEY = os.environ.get("ADMIN_TOKEN", "dev-admin-token")

# Bypass proxy for localhost
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def req(path, method="GET", body=None, headers=None):
    hdrs = {"Content-Type": "application/json"}
    if headers:
        hdrs.update(headers)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
    try:
        with opener.open(r, timeout=30) as resp:
            ctype = resp.headers.get("Content-Type", "")
            raw = resp.read().decode("utf-8")
            if "application/json" in ctype:
                return resp.status, json.loads(raw)
            return resp.status, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


# 1. Static assets
st, html = req("/")
assert st == 200 and "轻小说翻译盲测" in html, f"Index failed: {st}"
print("[1] Static frontend '/' OK")

# 2. Annotator registration & recovery
st, ann = req("/api/annotator/register", "POST", {"nickname": "测试读者Alpha"})
assert st == 200 and ann["recovery_code"].startswith("lna_id_"), ann
code = ann["recovery_code"]
st, rec = req("/api/annotator/recover", "POST", {"recovery_code": code})
assert st == 200 and rec["nickname"] == "测试读者Alpha"
print("[2] Annotator register & recovery OK:", code[:16] + "...")

# 3. Edge case: Custom filter with ONLY two Taiwan translators -> must return helpful error!
st, err_tw = req(
    "/api/match/next",
    "POST",
    {"session_id": "test_s1", "selected_participant_ids": ["tw:可伦", "tw:郑人彦"]},
    {"X-Annotator-Code": code},
)
assert st == 400 and "同一轻小说段落仅有一版台版官翻" in err_tw["error"], err_tw
print("[3] Two-TW-translators-only guard OK:", err_tw["error"])

# 4. Sample 3 blind matches & cast votes + verify pre-vote blindness & post-vote reveal
for idx, outcome in enumerate(["left", "right", "tie"], 1):
    st, m = req(
        "/api/match/next",
        "POST",
        {"session_id": "test_s1", "selected_participant_ids": None},
        {"X-Annotator-Code": code},
    )
    assert st == 200, m
    assert "left_participant_id" not in json.dumps(m), "LEAKED identity before vote!"
    assert len(m["left_paragraphs"]) == m["passage"]["line_count"]
    assert len(m["right_paragraphs"]) == m["passage"]["line_count"]

    st, vres = req(
        "/api/match/vote",
        "POST",
        {
            "assignment_id": m["assignment_id"],
            "outcome": outcome,
            "reason": f"E2E测试理由 #{idx}",
            "read_duration_ms": 12500,
        },
        {"X-Annotator-Code": code},
    )
    assert st == 200 and vres["reveal"]["left"] and vres["reveal"]["right"], vres
    print(f"[4.{idx}] Match {m['passage']['id']} voted '{outcome}' -> Revealed: {vres['reveal']['left']['display_name']} vs {vres['reveal']['right']['display_name']}")

# 5. Session summary
st, summ = req("/api/session/summary?session_id=test_s1", "GET", headers={"X-Annotator-Code": code})
assert st == 200 and summ["total_questions"] == 3 and len(summ["history"]) == 3, summ
print("[5] Session summary OK: breakdown count =", len(summ["participant_breakdown"]))

# 6. Leaderboard & Bradley-Terry recompute
req("/api/admin/recompute", "POST", {}, {"X-Admin-Token": ADMIN_KEY})
st, lb = req("/api/leaderboard")
assert st == 200 and lb["stats"]["total_votes"] == 3, lb
print("[6] Leaderboard BT computation OK! Top 3:", [(p["display_name"], p["elo_rating"]) for p in lb["participants"][:3]])

# 7. External Agent registration -> guide -> fetch 1 passage -> submit partial (1/50) -> complete -> admin approve!
st, ag_reg = req(
    "/api/agent/register",
    "POST",
    {"submitter_nickname": "Tester", "model_name": "test-model-v1", "reasoning_effort": "high", "notes": "partial 1-passage test"},
)
assert st == 200 and ag_reg["submission_token"].startswith("lna_sub_"), ag_reg
sub_tok = ag_reg["submission_token"]
sub_id = ag_reg["submission_id"]

st, guide_md = req(f"/api/agent/guide?token={sub_tok}")
assert st == 200 and "test-model-v1" in guide_md and "/api/agent/next" in guide_md
print("[7.1] Agent self-bootstrapping Markdown guide OK")

st, nxt = req(f"/api/agent/next?token={sub_tok}&limit=1")
assert st == 200 and len(nxt["passages"]) == 1
psg0 = nxt["passages"][0]

# Test QC failure on wrong line count first
st, bad_sub = req(
    f"/api/agent/submit?token={sub_tok}",
    "POST",
    {"items": [{"passage_id": psg0["passage_id"], "zh_paragraphs": ["只有一段错误译文"]}]},
)
assert st == 200 and bad_sub["results"][0]["qc_passed"] is False
print("[7.2] Agent QC wrong-line-count rejection OK:", bad_sub["results"][0]["qc_report"]["errors"])

# Now submit valid line-aligned Simplified Chinese paragraphs (including glossary terms)
glossary_str = " ".join(g["zh"] for g in psg0["glossary"])
fake_valid_paras = [f"「测试译文第{i+1}段」{glossary_str}。" for i in range(psg0["line_count"])]
st, good_sub = req(
    f"/api/agent/submit?token={sub_tok}",
    "POST",
    {"items": [{"passage_id": psg0["passage_id"], "zh_paragraphs": fake_valid_paras}]},
)
assert st == 200 and good_sub["results"][0]["qc_passed"] is True, good_sub
req(f"/api/agent/complete?token={sub_tok}", "POST", {})
print("[7.3] Agent partial 1-passage submission & QC pass OK!")

# 8. Admin review & approve partial submission
st, adm_ov = req("/api/admin/overview", "GET", headers={"X-Admin-Token": ADMIN_KEY})
assert st == 200 and any(s["id"] == sub_id for s in adm_ov["submissions"])
st, adm_rev = req(
    "/api/admin/review",
    "POST",
    {"submission_id": sub_id, "action": "approve", "admin_note": "LGTM"},
    {"X-Admin-Token": ADMIN_KEY},
)
assert st == 200 and adm_rev["approved_passages"] == 1, adm_rev
print("[8] Admin partial submission approval OK ->", adm_rev["participant_id"])

print("\nALL E2E ASSERTIONS PASSED!")
