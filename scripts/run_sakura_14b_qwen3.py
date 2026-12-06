# -*- coding: utf-8 -*-
"""
Batch translator for all 200 Light Novel Arena passages using
SakuraLLM/Sakura-14B-Qwen3-v2.0beta1 (bfloat16) via vLLM.

Strictly follows the official Sakura-14B-Qwen3-v2.0beta1 README prompt specification:
- No system prompt; no <think> injection (raw ChatML via vLLM generate)
- Glossary prompt when active glossary entries exist; concise prompt when empty
- Official multi-turn preceding context (user: prev_ja -> assistant: prev_zh -> user: cur)
  for sub-chunk fallback when whole-passage generation merges/splits lines
- Multi-step parameter adjustment ladder (temperature / top_p / frequency_penalty / repetition_penalty)
  to eliminate repetition/degeneration loops.
"""
import argparse
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

TRADITIONAL_CHARS_RE = re.compile(
    r"[這們說對開關會時間樣東車長門見貝頁風飛馬魚鳥麗麼發裡為與無從頭實點體書學國話語電氣機聲聽覺親愛業動務經現題問應處變將種總給結統線網級紀約紅紙練組終絡維緒續繪繼響顯類顧願顏顆額養驗驚髮鬥鬧鮮鳴鳳麥麵黃黨齊齒龍龜]"
)
JAPANESE_KANA_RE = re.compile(r"[\u3041-\u3096\u30A1-\u30FA]")
LEAKED_MARKERS_RE = re.compile(
    r"<\|im_|<\|endoftext\|>|<think>|</think>|根据以下术语表|将下面的日文文本|结合历史剧情|^AI[:：]"
)
CHAR_REPEAT_RE = re.compile(r"([^\s。！？…—「」『』、，·.,!?\-—~～])\1{7,}")
PHRASE_REPEAT_RE = re.compile(r"(.{3,24}?)\1{3,}")

PARAM_LADDER = [
    {"name": "p1_official", "temperature": 0.10, "top_p": 0.30, "top_k": 40, "frequency_penalty": 0.00, "repetition_penalty": 1.00},
    {"name": "p2_freq010",  "temperature": 0.15, "top_p": 0.45, "top_k": 40, "frequency_penalty": 0.10, "repetition_penalty": 1.00},
    {"name": "p3_freq020",  "temperature": 0.25, "top_p": 0.65, "top_k": 40, "frequency_penalty": 0.20, "repetition_penalty": 1.03},
    {"name": "p4_freq032",  "temperature": 0.40, "top_p": 0.80, "top_k": 40, "frequency_penalty": 0.32, "repetition_penalty": 1.06},
    {"name": "p5_freq045",  "temperature": 0.50, "top_p": 0.85, "top_k": 40, "frequency_penalty": 0.45, "repetition_penalty": 1.10},
]


def normalize_to_corner_quotes(text: str) -> str:
    s = text.replace("\r\n", "\n").strip()
    s = re.sub(r"[・‧•]", "·", s)
    s = re.sub(r"[─―]{2,}", "——", s)
    s = re.sub(r"(?<!—)—(?!—)", "——", s)
    s = re.sub(r"\.{3,}|。{3,}", "……", s)
    s = re.sub(r"(?<!…)…(?!…)", "……", s)
    s = re.sub(r"“([^”]*)”", r"「\1」", s)
    s = re.sub(r"‘([^’]*)’", r"『\1』", s)
    if re.search(r"[“”]", s):
        state = [True]
        def _rep_dq(_m):
            ch = "「" if state[0] else "」"
            state[0] = not state[0]
            return ch
        s = re.sub(r"[“”]", _rep_dq, s)
    if re.search(r"[‘’]", s):
        state = [True]
        def _rep_sq(_m):
            ch = "『" if state[0] else "』"
            state[0] = not state[0]
            return ch
        s = re.sub(r"[‘’]", _rep_sq, s)
    if '"' in s:
        state = [True]
        def _rep_aq(_m):
            ch = "「" if state[0] else "」"
            state[0] = not state[0]
            return ch
        s = re.sub(r'"', _rep_aq, s)
    s = re.sub(r"^[\s\u3000]+", "", s)
    return s


def build_user_prompt(ja_text: str, glossary: list[dict]) -> str:
    seen = set()
    gpt_lines = []
    for g in glossary or []:
        src = (g.get("ja") or "").strip()
        dst = (g.get("zh") or "").strip()
        if not src or not dst or src in seen:
            continue
        if src in ja_text:
            seen.add(src)
            info = (g.get("note") or g.get("info") or "").strip()
            if info:
                gpt_lines.append(f"{src}->{dst} #{info}")
            else:
                gpt_lines.append(f"{src}->{dst}")
    if gpt_lines:
        gpt_dict_raw_text = "\n".join(gpt_lines)
        return (
            "根据以下术语表（可以为空）：\n"
            + gpt_dict_raw_text
            + "\n将下面的日文文本根据对应关系和备注翻译成中文："
            + ja_text
        )
    return "将下面的日文文本翻译成中文：" + ja_text


def build_chatml_prompt(
    ja_text: str,
    glossary: list[dict],
    prev_ja: str | None = None,
    prev_zh: str | None = None,
) -> str:
    user_content = build_user_prompt(ja_text, glossary)
    if prev_ja and prev_zh:
        return (
            f"<|im_start|>user\n{prev_ja}<|im_end|>\n"
            f"<|im_start|>assistant\n{prev_zh}<|im_end|>\n"
            f"<|im_start|>user\n{user_content}<|im_end|>\n"
            f"<|im_start|>assistant\n"
        )
    return f"<|im_start|>user\n{user_content}<|im_end|>\n<|im_start|>assistant\n"


def has_degeneration(ja_text: str, zh_text: str, finish_reason: str | None, glossary: list[dict], max_kana: int = 2) -> list[str]:
    reasons = []
    if finish_reason == "length":
        reasons.append("hit_max_tokens")
    if not zh_text.strip():
        reasons.append("empty_output")
        return reasons
    if LEAKED_MARKERS_RE.search(zh_text):
        reasons.append("leaked_prompt_or_token")

    for m in CHAR_REPEAT_RE.finditer(zh_text):
        ch = m.group(1)
        # Allow only if Japanese source also has heavy character elongation/repetition (6+ chars)
        if not re.search(r"(.)\1{5,}", ja_text):
            reasons.append(f"char_repeat:{ch}")
            break

    for m in PHRASE_REPEAT_RE.finditer(zh_text):
        phrase = m.group(1)
        if not re.search(r"(.{2,20}?)\1{2,}", ja_text):
            reasons.append(f"phrase_repeat:{phrase[:10]}")
            break

    kana = JAPANESE_KANA_RE.findall(zh_text)
    if len(kana) > max_kana:
        reasons.append(f"untranslated_kana:{len(kana)}")

    txt_no_gl = zh_text
    for g in glossary or []:
        if g.get("zh"):
            txt_no_gl = txt_no_gl.replace(g["zh"], "")
    trad = TRADITIONAL_CHARS_RE.findall(txt_no_gl)
    if len(trad) > 4:
        reasons.append(f"traditional_chars:{len(trad)}")

    if len(ja_text) >= 24:
        ratio = len(zh_text) / len(ja_text)
        if ratio < 0.22 or ratio > 2.45:
            reasons.append(f"abnormal_length_ratio:{ratio:.2f}")

    return reasons


def validate_chunk_output(
    ja_lines: list[str],
    raw_text: str,
    finish_reason: str | None,
    glossary: list[dict],
    allow_single_join: bool = False,
) -> tuple[bool, list[str], list[str]]:
    ja_joined = "\n".join(ja_lines)
    deg = has_degeneration(ja_joined, raw_text, finish_reason, glossary, max_kana=(1 if len(ja_lines) == 1 else 2))
    if deg:
        return False, [], deg

    lines = [normalize_to_corner_quotes(ln) for ln in raw_text.strip().splitlines() if ln.strip()]
    if len(ja_lines) == 1 and len(lines) > 1 and allow_single_join:
        lines = [normalize_to_corner_quotes("".join(lines))]

    if len(lines) != len(ja_lines):
        return False, lines, [f"line_count_mismatch:{len(lines)}!={len(ja_lines)}"]

    for idx, (ja_l, zh_l) in enumerate(zip(ja_lines, lines)):
        if not zh_l:
            return False, lines, [f"empty_line:{idx}"]
        if len(ja_l) >= 20:
            r = len(zh_l) / len(ja_l)
            if r < 0.18 or r > 2.6:
                return False, lines, [f"line_ratio:{idx}:{r:.2f}"]

    return True, lines, []


def make_sampling_params(SamplingParams, cfg: dict, max_tokens: int, seed: int):
    return SamplingParams(
        temperature=cfg["temperature"],
        top_p=cfg["top_p"],
        top_k=cfg["top_k"],
        frequency_penalty=cfg["frequency_penalty"],
        repetition_penalty=cfg["repetition_penalty"],
        max_tokens=max_tokens,
        seed=seed,
        stop=["<|im_end|>", "<|endoftext|>"],
        stop_token_ids=[151645, 151643],
    )


def translate_subchunk_with_ladder(
    llm,
    SamplingParams,
    ja_lines: list[str],
    glossary: list[dict],
    prev_ja_lines: list[str],
    prev_zh_lines: list[str],
    seed_base: int,
) -> tuple[list[str] | None, str]:
    ja_text = "\n".join(ja_lines)
    prev_ja = "\n".join(prev_ja_lines[-6:]) if prev_ja_lines else None
    prev_zh = "\n".join(prev_zh_lines[-6:]) if prev_zh_lines else None
    prompt = build_chatml_prompt(ja_text, glossary, prev_ja, prev_zh)
    max_toks = max(384, min(2048, len(ja_text) * 3 + 128))

    for step_idx, cfg in enumerate(PARAM_LADDER):
        sp = make_sampling_params(SamplingParams, cfg, max_toks, seed_base + step_idx)
        out = llm.generate([prompt], sp, use_tqdm=False)[0].outputs[0]
        ok, norm_lines, _errs = validate_chunk_output(
            ja_lines,
            out.text,
            out.finish_reason,
            glossary,
            allow_single_join=(len(ja_lines) == 1 and step_idx >= 1),
        )
        if ok:
            return norm_lines, cfg["name"]

    return None, "failed"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="SakuraLLM/Sakura-14B-Qwen3-v2.0beta1")
    ap.add_argument("--passages", required=True)
    ap.add_argument("--outdir", required=True)
    ap.add_argument("--tp", type=int, default=2)
    ap.add_argument("--seed", type=int, default=20261205)
    args = ap.parse_args()

    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    passages = json.loads(Path(args.passages).read_text(encoding="utf-8"))

    pending = []
    for p in passages:
        out_fp = outdir / f"{p['passage_id']}.json"
        if out_fp.exists():
            try:
                existing = json.loads(out_fp.read_text(encoding="utf-8"))
                if len(existing.get("zh_paragraphs", [])) == len(p["ja_paragraphs"]):
                    continue
            except Exception:
                pass
        pending.append(p)

    print(f"Total passages: {len(passages)}, pending: {len(pending)}", flush=True)
    if not pending:
        return

    from vllm import LLM, SamplingParams

    t0 = time.time()
    llm = LLM(
        model=args.model,
        tensor_parallel_size=args.tp,
        dtype="bfloat16",
        max_model_len=4096,
        gpu_memory_utilization=0.88,
        max_num_seqs=24,
        enforce_eager=True,
        enable_prefix_caching=True,
        seed=args.seed,
    )
    print(f"Loaded vLLM in {time.time() - t0:.1f}s", flush=True)

    # Wave 1..4: Whole-passage batched inference across parameter anti-degeneration ladder
    remaining = pending[:]
    stats = {}

    for wave_idx, cfg in enumerate(PARAM_LADDER[:4]):
        if not remaining:
            break
        print(f"\n=== Whole-Passage Wave {wave_idx + 1} ({cfg['name']}) on {len(remaining)} passages ===", flush=True)
        prompts = [build_chatml_prompt("\n".join(p["ja_paragraphs"]), p.get("glossary", [])) for p in remaining]
        sp = make_sampling_params(SamplingParams, cfg, max_tokens=2048, seed=args.seed + wave_idx)
        outputs = llm.generate(prompts, sp, use_tqdm=True)

        next_remaining = []
        solved_this_wave = 0
        for p, req_out in zip(remaining, outputs):
            r = req_out.outputs[0]
            ok, norm_lines, errs = validate_chunk_output(
                p["ja_paragraphs"], r.text, r.finish_reason, p.get("glossary", []), allow_single_join=False
            )
            if ok:
                rec = {
                    "passage_id": p["passage_id"],
                    "model_slug": "sakura-14b-qwen3-v2.0beta1",
                    "zh_paragraphs": norm_lines,
                    "meta": {
                        "mode": "whole_passage",
                        "param_preset": cfg["name"],
                        "tokens": len(r.token_ids),
                    },
                }
                (outdir / f"{p['passage_id']}.json").write_text(
                    json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8"
                )
                solved_this_wave += 1
                stats[cfg["name"]] = stats.get(cfg["name"], 0) + 1
            else:
                print(f"  [{p['passage_id']}] retry needed ({', '.join(errs[:2])})", flush=True)
                next_remaining.append(p)

        print(f"Wave {wave_idx + 1} solved {solved_this_wave}, remaining {len(next_remaining)}", flush=True)
        remaining = next_remaining

    # Wave 5: Sub-chunk Rolling-Context Fallback (official multi-turn prev_ja/prev_zh format)
    if remaining:
        print(f"\n=== Rolling-Context Sub-Chunk Fallback on {len(remaining)} passages ===", flush=True)
        for p in remaining:
            pid = p["passage_id"]
            ja_all = p["ja_paragraphs"]
            glossary = p.get("glossary", [])
            zh_accum: list[str] = []
            ja_accum: list[str] = []
            modes_used = []

            idx = 0
            BLOCK = 4
            while idx < len(ja_all):
                block_ja = ja_all[idx : idx + BLOCK]
                norm_block, preset_used = translate_subchunk_with_ladder(
                    llm, SamplingParams, block_ja, glossary, ja_accum, zh_accum, args.seed + 100 + idx
                )
                if norm_block is not None:
                    zh_accum.extend(norm_block)
                    ja_accum.extend(block_ja)
                    modes_used.append(f"b{len(block_ja)}:{preset_used}")
                    idx += len(block_ja)
                else:
                    # Fallback to line-by-line with rolling multi-turn context for this block
                    for sub_ja in block_ja:
                        single_out, single_preset = translate_subchunk_with_ladder(
                            llm, SamplingParams, [sub_ja], glossary, ja_accum, zh_accum, args.seed + 500 + len(zh_accum)
                        )
                        if single_out is None:
                            # Emergency relaxed single-line pass (strip kana if any stray exclamation)
                            sp_last = make_sampling_params(SamplingParams, PARAM_LADDER[-1], 512, args.seed + 999)
                            pr = build_chatml_prompt(
                                sub_ja,
                                glossary,
                                "\n".join(ja_accum[-6:]) if ja_accum else None,
                                "\n".join(zh_accum[-6:]) if zh_accum else None,
                            )
                            raw_last = llm.generate([pr], sp_last, use_tqdm=False)[0].outputs[0].text
                            cleaned = JAPANESE_KANA_RE.sub("", raw_last)
                            lines_last = [normalize_to_corner_quotes(x) for x in cleaned.splitlines() if x.strip()]
                            single_out = [normalize_to_corner_quotes("".join(lines_last)) or "……"]
                            single_preset = "p5_emergency"
                        zh_accum.extend(single_out)
                        ja_accum.append(sub_ja)
                        modes_used.append(f"s1:{single_preset}")
                    idx += len(block_ja)

            assert len(zh_accum) == len(ja_all), f"{pid} length mismatch {len(zh_accum)} != {len(ja_all)}"
            rec = {
                "passage_id": pid,
                "model_slug": "sakura-14b-qwen3-v2.0beta1",
                "zh_paragraphs": zh_accum,
                "meta": {
                    "mode": "rolling_context_subchunk",
                    "steps": modes_used,
                },
            }
            (outdir / f"{pid}.json").write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
            stats["rolling_context_subchunk"] = stats.get("rolling_context_subchunk", 0) + 1
            print(f"  [{pid}] solved via rolling-context ({len(ja_all)} lines)", flush=True)

    summary = {
        "total_passages": len(passages),
        "completed_files": len(list(outdir.glob("P*.json"))),
        "stats": stats,
        "elapsed_sec": round(time.time() - t0, 1),
    }
    (outdir / "_run_summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n=== ALL DONE ===", json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
