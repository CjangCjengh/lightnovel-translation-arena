# -*- coding: utf-8 -*-
"""
Generates idempotent D1 SQL seed files (data/seed_part_*.sql and data/seed.sql)
from data/passages_200_ready.json, data/models_manifest.json, and data/model_outputs/*.
Uses non-destructive ON CONFLICT DO UPDATE so live votes and ratings are preserved.
"""
import datetime
import glob
import json
import os
import sys
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
PASSAGES_FILE_310 = DATA_DIR / "passages_310_ready.json"
PASSAGES_SORT_310 = DATA_DIR / "passages_310_sort_order.json"
PASSAGES_FILE_300 = DATA_DIR / "passages_300_ready.json"
PASSAGES_SORT_300 = DATA_DIR / "passages_300_sort_order.json"
PASSAGES_FILE_200 = DATA_DIR / "passages_200_ready.json"
PASSAGES_SORT_200 = DATA_DIR / "passages_200_sort_order.json"
PASSAGES_FILE_50 = DATA_DIR / "passages_50_ready.json"
MANIFEST_FILE = DATA_DIR / "models_manifest.json"
MODELS_ROOT = DATA_DIR / "model_outputs"


def sql_str(val) -> str:
    if val is None:
        return "NULL"
    s = str(val).replace("'", "''")
    return f"'{s}'"


def main():
    require_complete = "--allow-partial" not in sys.argv
    if PASSAGES_FILE_310.exists():
        pfile, sfile = PASSAGES_FILE_310, PASSAGES_SORT_310
    elif PASSAGES_FILE_300.exists():
        pfile, sfile = PASSAGES_FILE_300, PASSAGES_SORT_300
    elif PASSAGES_FILE_200.exists():
        pfile, sfile = PASSAGES_FILE_200, PASSAGES_SORT_200
    else:
        pfile, sfile = PASSAGES_FILE_50, PASSAGES_SORT_200
    passages = json.loads(pfile.read_text(encoding="utf-8"))
    manifest = json.loads(MANIFEST_FILE.read_text(encoding="utf-8")) if MANIFEST_FILE.exists() else []

    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    stmts = []

    # 1. Official Taiwan Translators
    tw_translators = {}
    for p in passages:
        tr_zh = p["translator_zh"]
        is_rec = 1 if p["group"] == "recommended" else 0
        pid = f"tw:{tr_zh}"
        tw_translators[pid] = {
            "id": pid,
            "display_name": f"{tr_zh}（台版官翻）",
            "translator_name": tr_zh,
            "is_recommended": is_rec,
        }

    rec_count = max(1, sum(1 for x in tw_translators.values() if x["is_recommended"] == 1))
    oth_count = max(1, sum(1 for x in tw_translators.values() if x["is_recommended"] == 0))

    for pid, info in sorted(tw_translators.items()):
        init_weight = (0.5 / rec_count) if info["is_recommended"] == 1 else (0.5 / oth_count)
        stmts.append(
            f"INSERT INTO participants "
            f"(id, display_name, kind, model_name, reasoning_effort, translator_name, is_recommended, source, submitter_name, model_tier, in_default_pool, active, elo_rating, elo_ci_low, elo_ci_high, matches_count, wins_count, losses_count, ties_count, dynamic_weight, created_at) "
            f"VALUES ({sql_str(pid)}, {sql_str(info['display_name'])}, 'tw_translator', NULL, NULL, {sql_str(info['translator_name'])}, {info['is_recommended']}, 'official', NULL, 'tw', 1, 1, 1500.0, 1500.0, 1500.0, 0, 0, 0, 0, {init_weight:.6f}, {sql_str(now)}) "
            f"ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, is_recommended = excluded.is_recommended, model_tier = 'tw', in_default_pool = 1, active = 1;"
        )

    # 2. Baseline AI Models
    for m in manifest:
        mid = m["id"]
        disp = m["display_name"]
        mname = m["model_name"]
        effort = m.get("reasoning_effort", "default")
        tier = m.get("model_tier", "flagship")
        in_def = int(m.get("in_default_pool", 1))
        stmts.append(
            f"INSERT INTO participants "
            f"(id, display_name, kind, model_name, reasoning_effort, translator_name, is_recommended, source, submitter_name, model_tier, in_default_pool, active, elo_rating, elo_ci_low, elo_ci_high, matches_count, wins_count, losses_count, ties_count, dynamic_weight, created_at) "
            f"VALUES ({sql_str(mid)}, {sql_str(disp)}, 'model', {sql_str(mname)}, {sql_str(effort)}, NULL, 0, 'official', NULL, {sql_str(tier)}, {in_def}, 1, 1500.0, 1500.0, 1500.0, 0, 0, 0, 0, 1.0, {sql_str(now)}) "
            f"ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, model_name = excluded.model_name, reasoning_effort = excluded.reasoning_effort, model_tier = excluded.model_tier, in_default_pool = excluded.in_default_pool, active = 1;"
        )

    # 3. Passages + Taiwan Official Translations
    sort_map = json.loads(sfile.read_text(encoding="utf-8")) if sfile.exists() else {}
    for idx, p in enumerate(passages, 1):
        psg_id = p["passage_id"]
        s_ord = sort_map.get(psg_id, idx)
        tw_pid = f"tw:{p['translator_zh']}"
        glossary_json = json.dumps(p["glossary"], ensure_ascii=False)
        ja_json = json.dumps(p["ja_paragraphs"], ensure_ascii=False)
        tw_zh_json = json.dumps(p["zh_simplified_paragraphs"], ensure_ascii=False)

        stmts.append(
            f"INSERT INTO passages "
            f"(id, sort_order, series_ja, series_zh, volume_label, repo_path, tw_participant_id, tw_translator_group, context_note, glossary_json, ja_paragraphs_json, char_count_ja, line_count, created_at) "
            f"VALUES ({sql_str(psg_id)}, {s_ord}, {sql_str(p['series_ja'])}, {sql_str(p['series_zh'])}, {sql_str(p['vol_title_zh'])}, {sql_str(p['repo_path'])}, {sql_str(tw_pid)}, {sql_str(p['group'])}, {sql_str(p['context_note'])}, {sql_str(glossary_json)}, {sql_str(ja_json)}, {p['char_count_ja']}, {p['line_count']}, {sql_str(now)}) "
            f"ON CONFLICT(id) DO UPDATE SET sort_order = excluded.sort_order, context_note = excluded.context_note, glossary_json = excluded.glossary_json, ja_paragraphs_json = excluded.ja_paragraphs_json;"
        )

        tr_id = f"{psg_id}::{tw_pid}"
        stmts.append(
            f"INSERT INTO translations (id, passage_id, participant_id, zh_paragraphs_json, created_at) "
            f"VALUES ({sql_str(tr_id)}, {sql_str(psg_id)}, {sql_str(tw_pid)}, {sql_str(tw_zh_json)}, {sql_str(now)}) "
            f"ON CONFLICT(passage_id, participant_id) DO UPDATE SET zh_paragraphs_json = excluded.zh_paragraphs_json;"
        )

    # 4. AI Model Translations
    valid_pids = {p["passage_id"] for p in passages}
    total_ai_trans = 0
    for m in manifest:
        mid = m["id"]
        disp = m["display_name"]
        slug = m["slug"]
        expected_cnt = int(m.get("expected_count", len(passages)))
        mdir = MODELS_ROOT / slug
        files = sorted(glob.glob(str(mdir / "P*.json")))
        print(f"Model {disp}: {len(files)}/{expected_cnt} files found")
        if require_complete and len(files) < expected_cnt:
            raise RuntimeError(f"Model {slug} incomplete: {len(files)}/{expected_cnt} (pass --allow-partial)")
        for fp in files:
            d = json.loads(Path(fp).read_text(encoding="utf-8"))
            psg_id = d["passage_id"]
            if psg_id not in valid_pids:
                continue
            zh_json = json.dumps(d["zh_paragraphs"], ensure_ascii=False)
            tr_id = f"{psg_id}::{mid}"
            stmts.append(
                f"INSERT INTO translations (id, passage_id, participant_id, zh_paragraphs_json, created_at) "
                f"VALUES ({sql_str(tr_id)}, {sql_str(psg_id)}, {sql_str(mid)}, {sql_str(zh_json)}, {sql_str(now)}) "
                f"ON CONFLICT(passage_id, participant_id) DO UPDATE SET zh_paragraphs_json = excluded.zh_paragraphs_json;"
            )
            total_ai_trans += 1

    for old_f in glob.glob(str(DATA_DIR / "seed_part_*.sql")):
        os.remove(old_f)

    CHUNK = 250
    part_files = []
    for i in range(0, len(stmts), CHUNK):
        pnum = (i // CHUNK) + 1
        pf = DATA_DIR / f"seed_part_{pnum:02d}.sql"
        pf.write_text("\n".join(stmts[i : i + CHUNK]) + "\n", encoding="utf-8")
        part_files.append(pf)

    (DATA_DIR / "seed.sql").write_text("\n".join(stmts) + "\n", encoding="utf-8")
    print(f"Wrote {len(part_files)} chunk files ({len(tw_translators)} TW translators, {len(manifest)} AI models, {len(passages)} passages, {total_ai_trans} AI translations)")


if __name__ == "__main__":
    main()
