# -*- coding: utf-8 -*-
"""
Multi-GPU parallel + batched translator for all 200 Light Novel Arena passages
using SakuraLLM/Sakura-32B-Qwen2beta-v0.9.1-GGUF (q4km) via Sakura-13B-Galgame's LlamaCpp engine.

Prompt & Glossary alignment for v0.9.1:
- Official Sakura v0.9 Japanese ChatML system + user prompt
- Katakana-boundary-safe & longest-first pre-translation glossary substitution (standard v0.9 workflow)
- Multi-step parameter anti-degeneration ladder (temperature / top_p / frequency_penalty / repetition_penalty)
- Rolling multi-turn context sub-chunk / single-line fallback whenever whole-passage merges/splits lines or shifts quotes
"""
import argparse
import json
import multiprocessing as mp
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

SAKURA_V09_SYSTEM = (
    "你是一个轻小说翻译模型，可以流畅通顺地以日本轻小说的风格将日文翻译成简体中文，"
    "并联系上下文正确使用人称代词，不擅自添加原文中没有的代词。"
)

TRADITIONAL_CHARS_RE = re.compile(
    r"[這們說對開關會時間樣東車長門見貝頁風飛馬魚鳥麗麼發裡為與無從頭實點體書學國話語電氣機聲聽覺親愛業動務經現題問應處變將種總給結統線網級紀約紅紙練組終絡維緒續繪繼響顯類顧願顏顆額養驗驚髮鬥鬧鮮鳴鳳麥麵黃黨齊齒龍龜]"
)
JAPANESE_KANA_RE = re.compile(r"[\u3041-\u3096\u30A1-\u30FA]")
PURE_KATAKANA_RE = re.compile(r"^[\u30A1-\u30FAー・＝]+$")
LEAKED_MARKERS_RE = re.compile(
    r"<\|im_|<\|endoftext\|>|<think>|</think>|将下面的日文文本翻译成中文|你是一个轻小说翻译模型|^AI[:：]"
)
CHAR_REPEAT_RE = re.compile(r"([^\s。！？…—「」『』、，·.,!?\-—~～])\1{7,}")
PHRASE_REPEAT_RE = re.compile(r"(.{3,24}?)\1{3,}")

PARAM_LADDER = [
    {"name": "p1_official", "temperature": 0.10, "top_p": 0.30, "top_k": 40, "frequency_penalty": 0.00, "repetition_penalty": 1.00},
    {"name": "p2_freq008",  "temperature": 0.15, "top_p": 0.45, "top_k": 40, "frequency_penalty": 0.08, "repetition_penalty": 1.00},
    {"name": "p3_freq020",  "temperature": 0.25, "top_p": 0.65, "top_k": 40, "frequency_penalty": 0.20, "repetition_penalty": 1.03},
    {"name": "p4_freq035",  "temperature": 0.40, "top_p": 0.80, "top_k": 40, "frequency_penalty": 0.35, "repetition_penalty": 1.06},
    {"name": "p5_freq050",  "temperature": 0.50, "top_p": 0.85, "top_k": 40, "frequency_penalty": 0.50, "repetition_penalty": 1.10},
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


def apply_v09_glossary_presub(ja_text: str, glossary: list[dict]) -> str:
    """Apply longest-first glossary substitution with Katakana word-boundary protection."""
    if not glossary:
        return ja_text
    out = ja_text
    valid = [g for g in glossary if (g.get("ja") or "").strip() and (g.get("zh") or "").strip()]
    for g in sorted(valid, key=lambda x: len(x["ja"].strip()), reverse=True):
        src = g["ja"].strip()
        dst = g["zh"].strip()
        if src == dst or src not in out:
            continue
        if PURE_KATAKANA_RE.match(src):
            pat = re.compile(r"(?<![\u30A1-\u30FAー・])" + re.escape(src) + r"(?![\u30A1-\u30FAー・])")
            out = pat.sub(dst, out)
        else:
            out = out.replace(src, dst)
    return out


def build_v09_prompt(
    ja_text: str,
    glossary: list[dict],
    prev_ja: str | None = None,
    prev_zh: str | None = None,
) -> str:
    sub_cur = apply_v09_glossary_presub(ja_text, glossary)
    if prev_ja and prev_zh:
        sub_prev = apply_v09_glossary_presub(prev_ja, glossary)
        return (
            f"<|im_start|>system\n{SAKURA_V09_SYSTEM}<|im_end|>\n"
            f"<|im_start|>user\n将下面的日文文本翻译成中文：{sub_prev}<|im_end|>\n"
            f"<|im_start|>assistant\n{prev_zh}<|im_end|>\n"
            f"<|im_start|>user\n将下面的日文文本翻译成中文：{sub_cur}<|im_end|>\n"
            f"<|im_start|>assistant\n"
        )
    return (
        f"<|im_start|>system\n{SAKURA_V09_SYSTEM}<|im_end|>\n"
        f"<|im_start|>user\n将下面的日文文本翻译成中文：{sub_cur}<|im_end|>\n"
        f"<|im_start|>assistant\n"
    )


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

    # Guard against hidden merge+split line shifts on multi-line chunks
    consec_q_mis = 0
    for idx, (ja_l, zh_l) in enumerate(zip(ja_lines, lines)):
        if not zh_l:
            return False, lines, [f"empty_line:{idx}"]
        if len(ja_l) >= 24:
            r = len(zh_l) / len(ja_l)
            if r < 0.18 or r > 2.6:
                return False, lines, [f"line_ratio:{idx}:{r:.2f}"]
        ja_q = ja_l.startswith(("「", "『", "（"))
        zh_q = zh_l.startswith(("「", "『", "（", "——「"))
        if ja_q != zh_q:
            consec_q_mis += 1
            if consec_q_mis >= 3:
                return False, lines, [f"quote_shift_at:{idx}"]
        else:
            consec_q_mis = 0

    return True, lines, []


def make_gen_cfg(GenerationConfig, cfg: dict, max_tokens: int):
    gc = GenerationConfig(
        temperature=cfg["temperature"],
        top_p=cfg["top_p"],
        top_k=cfg["top_k"],
        max_new_tokens=max_tokens,
        repetition_penalty=cfg["repetition_penalty"],
        do_sample=True,
    )
    gc.frequency_penalty = cfg["frequency_penalty"]
    return gc


def worker_main(worker_idx: int, gpu_id: str, shard_passages: list[dict], model_path: str, sakura_repo: str, outdir_str: str, batch_size: int, seed: int):
    os.environ["CUDA_VISIBLE_DEVICES"] = str(gpu_id)
    sys.path.insert(0, sakura_repo)
    from utils.model import SakuraModelConfig
    from infers.llama import LlamaCpp
    from transformers import GenerationConfig

    outdir = Path(outdir_str)
    t0 = time.time()
    cfg = SakuraModelConfig(
        model_name_or_path=model_path,
        use_gptq_model=False,
        use_awq_model=False,
        use_gpu=True,
        llama_cpp=True,
        text_length=1024,
        batch_size=batch_size,
    )
    llm = LlamaCpp(cfg)
    llm.model.set_seed(seed + worker_idx * 1000)
    print(f"[GPU {gpu_id}] Loaded 32B GGUF in {time.time() - t0:.1f}s for {len(shard_passages)} passages", flush=True)

    remaining = shard_passages[:]
    stats = {}

    # Wave 1..3: Whole-passage batched generation
    for wave_idx, pcfg in enumerate(PARAM_LADDER[:3]):
        if not remaining:
            break
        gc = make_gen_cfg(GenerationConfig, pcfg, max_tokens=1900)
        next_rem = []
        solved = 0
        for start in range(0, len(remaining), batch_size):
            group = remaining[start : start + batch_size]
            prompts = [build_v09_prompt("\n".join(p["ja_paragraphs"]), p.get("glossary", [])) for p in group]
            outs = llm.batched_generate(prompts, gc)
            for p, (txt, n_toks, fin) in zip(group, outs):
                ok, norm_lines, errs = validate_chunk_output(
                    p["ja_paragraphs"], txt, fin, p.get("glossary", []), allow_single_join=False
                )
                if ok:
                    rec = {
                        "passage_id": p["passage_id"],
                        "model_slug": "sakura-32b-qwen2beta-v0.9.1-q4km",
                        "zh_paragraphs": norm_lines,
                        "meta": {"mode": "whole_passage", "param_preset": pcfg["name"], "tokens": n_toks, "gpu": gpu_id},
                    }
                    (outdir / f"{p['passage_id']}.json").write_text(
                        json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8"
                    )
                    solved += 1
                    stats[pcfg["name"]] = stats.get(pcfg["name"], 0) + 1
                else:
                    next_rem.append(p)
            print(
                f"[GPU {gpu_id}] Wave {wave_idx + 1} ({pcfg['name']}): batch {min(start + batch_size, len(remaining))}/{len(remaining)} | solved={solved}",
                flush=True,
            )
        remaining = next_rem

    # Rolling-context sub-chunk / single-line fallback for any line-merged or tricky passages
    if remaining:
        print(f"[GPU {gpu_id}] Rolling-context fallback on {len(remaining)} passages", flush=True)
        for p in remaining:
            pid = p["passage_id"]
            ja_all = p["ja_paragraphs"]
            glossary = p.get("glossary", [])
            zh_accum: list[str] = []
            ja_accum: list[str] = []
            steps_used = []

            idx = 0
            BLOCK = 4
            while idx < len(ja_all):
                block_ja = ja_all[idx : idx + BLOCK]
                prev_ja = "\n".join(ja_accum[-6:]) if ja_accum else None
                prev_zh = "\n".join(zh_accum[-6:]) if zh_accum else None
                block_ok = None
                used_name = ""

                for step_i, pcfg in enumerate(PARAM_LADDER[:4]):
                    pr = build_v09_prompt("\n".join(block_ja), glossary, prev_ja, prev_zh)
                    gc = make_gen_cfg(GenerationConfig, pcfg, max_tokens=max(384, len("\n".join(block_ja)) * 3 + 128))
                    txt, _nt, fin = llm.batched_generate([pr], gc)[0]
                    ok, norm_b, _e = validate_chunk_output(
                        block_ja, txt, fin, glossary, allow_single_join=(len(block_ja) == 1 and step_i >= 1)
                    )
                    if ok:
                        block_ok = norm_b
                        used_name = pcfg["name"]
                        break

                if block_ok is not None:
                    zh_accum.extend(block_ok)
                    ja_accum.extend(block_ja)
                    steps_used.append(f"b{len(block_ja)}:{used_name}")
                    idx += len(block_ja)
                else:
                    # Single-paragraph mode with rolling context (batched if independent? No, sequential keeps rolling context!)
                    for sub_ja in block_ja:
                        p_ja = "\n".join(ja_accum[-6:]) if ja_accum else None
                        p_zh = "\n".join(zh_accum[-6:]) if zh_accum else None
                        single_ok = None
                        s_name = ""
                        for step_i, pcfg in enumerate(PARAM_LADDER):
                            pr = build_v09_prompt(sub_ja, glossary, p_ja, p_zh)
                            gc = make_gen_cfg(GenerationConfig, pcfg, max_tokens=512)
                            txt, _nt, fin = llm.batched_generate([pr], gc)[0]
                            ok, norm_s, _e = validate_chunk_output(
                                [sub_ja], txt, fin, glossary, allow_single_join=(step_i >= 1)
                            )
                            if ok:
                                single_ok = norm_s
                                s_name = pcfg["name"]
                                break
                        if single_ok is None:
                            pr = build_v09_prompt(sub_ja, glossary, p_ja, p_zh)
                            gc = make_gen_cfg(GenerationConfig, PARAM_LADDER[-1], max_tokens=512)
                            txt, _nt, _fin = llm.batched_generate([pr], gc)[0]
                            cleaned = JAPANESE_KANA_RE.sub("", txt)
                            lns = [normalize_to_corner_quotes(x) for x in cleaned.splitlines() if x.strip()]
                            single_ok = [normalize_to_corner_quotes("".join(lns)) or "……"]
                            s_name = "p5_emergency"
                        zh_accum.extend(single_ok)
                        ja_accum.append(sub_ja)
                        steps_used.append(f"s1:{s_name}")
                    idx += len(block_ja)

            assert len(zh_accum) == len(ja_all), f"{pid} mismatch"
            rec = {
                "passage_id": pid,
                "model_slug": "sakura-32b-qwen2beta-v0.9.1-q4km",
                "zh_paragraphs": zh_accum,
                "meta": {"mode": "rolling_context_subchunk", "steps": steps_used, "gpu": gpu_id},
            }
            (outdir / f"{pid}.json").write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
            stats["rolling_context_subchunk"] = stats.get("rolling_context_subchunk", 0) + 1
            print(f"[GPU {gpu_id}] [{pid}] solved via rolling-context ({len(ja_all)} lines)", flush=True)

    print(f"[GPU {gpu_id}] FINISHED shard in {time.time() - t0:.1f}s | stats={stats}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="Path to sakura-32b-qwen2beta-v0.9.1-q4km.gguf")
    ap.add_argument("--sakura-repo", required=True, help="Path to cloned Sakura-13B-Galgame repository")
    ap.add_argument("--passages", required=True)
    ap.add_argument("--outdir", required=True)
    ap.add_argument("--gpus", default="0,4,6")
    ap.add_argument("--batch-size", type=int, default=6)
    ap.add_argument("--seed", type=int, default=20261205)
    args = ap.parse_args()

    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    passages = json.loads(Path(args.passages).read_text(encoding="utf-8"))

    pending = []
    for p in passages:
        fp = outdir / f"{p['passage_id']}.json"
        if fp.exists():
            try:
                ex = json.loads(fp.read_text(encoding="utf-8"))
                if len(ex.get("zh_paragraphs", [])) == len(p["ja_paragraphs"]):
                    continue
            except Exception:
                pass
        pending.append(p)

    gpu_list = [g.strip() for g in args.gpus.split(",") if g.strip()]
    print(f"Total passages={len(passages)}, pending={len(pending)}, GPUs={gpu_list}", flush=True)
    if not pending:
        return

    t0 = time.time()
    ctx = mp.get_context("spawn")
    procs = []
    for i, gid in enumerate(gpu_list):
        shard = pending[i :: len(gpu_list)]
        if not shard:
            continue
        pr = ctx.Process(
            target=worker_main,
            args=(i, gid, shard, args.model, args.sakura_repo, str(outdir), args.batch_size, args.seed),
        )
        pr.start()
        procs.append(pr)

    for pr in procs:
        pr.join()
        if pr.exitcode != 0:
            raise RuntimeError(f"Worker {pr.pid} exited with code {pr.exitcode}")

    done_cnt = len(list(outdir.glob("P*.json")))
    print(f"\n=== ALL 32B SHARDS DONE === completed={done_cnt}/{len(passages)} in {time.time() - t0:.1f}s", flush=True)


if __name__ == "__main__":
    main()
