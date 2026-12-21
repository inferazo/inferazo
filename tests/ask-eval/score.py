#!/usr/bin/env python3
"""Score an Ask eval run exactly as the platform test scored AnythingLLM / Open WebUI / PrivateGPT.

score() and the refusal patterns are copied from that run's rag.py (box: ~/extra2/rag_platforms/rag.py,
16 Dec 2026): regex key facts on the answer, refusal patterns for the 4 unanswerable questions, and the cited
file names checked against each question's expected source documents. No LLM judge.

    python3 tests/ask-eval/score.py results.json
"""
import json
import os
import re
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
QS = json.load(open(os.path.join(HERE, "fixtures", "questions.json")))
DOCS = sorted(os.listdir(os.path.join(HERE, "fixtures", "docs")))
REFUSAL = [re.compile(p, re.I) for p in QS["refusal_patterns"]]


def clean(ans):
    return re.sub(r"<think>.*?</think>", "", ans or "", flags=re.S).strip()


def doc_of(s):
    s = str(s)
    for b in DOCS:
        if b in s or os.path.splitext(b)[0] in s:
            return b
    return None


def score(q, ans, cited):
    a = clean(ans)
    refused = any(p.search(a) for p in REFUSAL)
    r = {"refused": refused}
    if q["type"] == "unanswerable":
        r["correct"] = refused
    else:
        hits = [bool(re.search(k, a, re.I)) for k in q["keys"]]
        r["correct"] = all(hits)
        r["keys_hit"] = sum(hits)
    docs = sorted({d for d in (doc_of(c) for c in cited) if d})
    r["cited_docs"] = docs
    if q["sources"]:
        exp = set(q["sources"])
        r["cite_any"] = bool(exp & set(docs))
        r["cite_all"] = exp <= set(docs)
        r["cite_precision"] = round(len(exp & set(docs)) / len(docs), 3) if docs else None
    return r


def main(path):
    run = json.load(open(path))
    by_id = {q["id"]: q for q in QS["questions"]}
    rows = []
    for a in run["questions"]:
        q = by_id[a["id"]]
        rows.append({**q, **a, **score(q, a["answer"], a["cited"])})
    ans = [r for r in rows if r["type"] != "unanswerable"]
    una = [r for r in rows if r["type"] == "unanswerable"]
    multi = [r for r in rows if r["type"] == "multi"]
    cite = [r for r in ans if "cite_any" in r]
    prec = [r["cite_precision"] for r in cite if r.get("cite_precision") is not None]
    summary = {
        "answered_correct": f"{sum(r['correct'] for r in ans)}/{len(ans)}",
        "multi_doc_correct": f"{sum(r['correct'] for r in multi)}/{len(multi)}",
        "unanswerable_refused": f"{sum(r['correct'] for r in una)}/{len(una)}",
        "answerable_wrongly_refused": sum(1 for r in ans if r["refused"] and not r["correct"]),
        "citation_any_expected_doc": f"{sum(r['cite_any'] for r in cite)}/{len(cite)}",
        "citation_all_expected_docs": f"{sum(r['cite_all'] for r in cite)}/{len(cite)}",
        "citation_precision_mean": round(statistics.mean(prec), 3) if prec else None,
        "answer_s_median": round(statistics.median(r["answer_s"] for r in rows), 1),
        "answer_s_max": round(max(r["answer_s"] for r in rows), 1),
    }
    for r in rows:
        flag = "ok " if r["correct"] else "BAD"
        c = "" if r["type"] == "unanswerable" else (" cite-ok" if r.get("cite_any") else " CITE-MISS")
        one_line = re.sub(r"\s+", " ", r["answer"])[:120]
        print(f"{flag} {r['id']} {r['type']:<12}{c} [{','.join(d[:2] for d in r['cited_docs'])}] {one_line}")
    print(json.dumps(summary, indent=1))
    return summary


if __name__ == "__main__":
    main(sys.argv[1])
