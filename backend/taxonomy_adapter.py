"""Adapter converting a music taxonomy to Gemini Decisions API schema."""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class QuestionMeta:
    question_id: str
    question_type: str  # "choice" | "score" | "noul"
    name: str
    category: str
    desc: str
    meta_json: str


def _clean_text(value: Any) -> str:
    return str(value or "").strip()


def load_and_adapt_taxonomy(taxonomy_path: Path) -> tuple[dict[str, Any], dict[str, QuestionMeta]]:
    """Parse taxonomy JSON and map choice/score/noul into Decisions API CreateDecisionRequest body.

    Returns:
        (request_body_partial, question_meta_map)
        where request_body_partial is {"questions": {...}} suitable for `gemini-api decide --body @file.json`.
    """
    raw = json.loads(taxonomy_path.read_text(encoding="utf-8"))

    questions: dict[str, dict[str, Any]] = {}
    metas: dict[str, QuestionMeta] = {}

    # 1. Choice questions
    for group in raw.get("choice", []):
        qid = _clean_text(group["id"])
        name = _clean_text(group.get("name"))
        desc = _clean_text(group.get("desc"))
        options = group.get("options", [])
        criteria: dict[str, str] = {}
        option_names: dict[str, str] = {}
        for opt in options:
            oid = _clean_text(opt["id"])
            oname = _clean_text(opt.get("name"))
            odesc = _clean_text(opt.get("desc"))
            criteria[oid] = f"{oname} - {odesc}" if oname and odesc else (oname or odesc)
            option_names[oid] = oname

        if not (2 <= len(criteria) <= 255):
            raise ValueError(f"Choice question {qid!r} has invalid option count: {len(criteria)}")

        questions[qid] = {
            "type": "choice",
            "instructions": f"{name}：{desc}" if name and desc else (name or desc),
            "criteria": criteria,
        }
        metas[qid] = QuestionMeta(
            question_id=qid,
            question_type="choice",
            name=name,
            category="choice",
            desc=desc,
            meta_json=json.dumps({"options": option_names}, ensure_ascii=False),
        )

    # 2. Score questions (0-based rubric levels)
    for item in raw.get("score", []):
        qid = _clean_text(item["id"])
        name = _clean_text(item.get("name"))
        scale = _clean_text(item.get("scale") or "0-4")
        desc = _clean_text(item.get("desc"))
        criteria_list = [_clean_text(c) for c in item.get("criteria", []) if _clean_text(c)]

        if scale == "0-5" and len(criteria_list) != 6:
            raise ValueError(f"{qid}: expected six score levels")
        if not (2 <= len(criteria_list) <= 255):
            raise ValueError(f"Score question {qid!r} has invalid criteria count: {len(criteria_list)}")

        questions[qid] = {
            "type": "score",
            "instructions": f"{name}（量表 {scale}）：{desc}",
            "criteria": criteria_list,
        }
        metas[qid] = QuestionMeta(
            question_id=qid,
            question_type="score",
            name=name,
            category=item.get("category", "score"),
            desc=desc,
            meta_json=json.dumps({"scale": scale, "criteria": criteria_list}, ensure_ascii=False),
        )

    # 3. Noul (binary) questions
    for item in raw.get("noul", []):
        qid = _clean_text(item["id"])
        name = _clean_text(item.get("name"))
        category = _clean_text(item.get("category") or "general")
        desc = _clean_text(item.get("desc"))
        false_desc = _clean_text(item.get("false_description"))

        criteria_obj: dict[str, str] = {"true_description": desc}
        if false_desc:
            criteria_obj["false_description"] = false_desc

        questions[qid] = {
            "type": "noul",
            "instructions": f"【{name}】",
            "criteria": criteria_obj,
        }
        metas[qid] = QuestionMeta(
            question_id=qid,
            question_type="noul",
            name=name,
            category=category,
            desc=desc,
            meta_json=json.dumps(
                {"false_description": false_desc} if false_desc else {},
                ensure_ascii=False,
            ),
        )

    if not questions:
        raise ValueError(f"No questions parsed from taxonomy: {taxonomy_path}")
    if len(questions) > 1000:
        raise ValueError(f"Question count {len(questions)} exceeds Decisions API 1000-question per-request limit")

    return {"questions": questions}, metas


def validate_answers(answers: dict | None, questions: dict) -> None:
    """Reject partial or invalid payloads before replacing any existing decisions."""
    if not questions or not isinstance(answers, dict) or answers.keys() != questions.keys():
        raise ValueError("打标问题与返回结果不一致，已保留原有数据")
    for qid, spec in questions.items():
        answer = answers[qid]
        kind = spec["type"]
        if not isinstance(answer, dict) or answer.get("type") != kind:
            raise ValueError(f"打标结果类型不匹配：{qid}")
        value = answer.get(kind)
        conf = answer.get("confidence", 0.0)
        if type(conf) not in (int, float) or not 0 <= conf <= 1:
            raise ValueError(f"打标置信度无效：{qid}")
        if kind == "choice":
            valid = isinstance(value, str) and value in spec["criteria"]
        else:
            maximum = 1 if kind == "noul" else len(spec["criteria"]) - 1
            valid = type(value) in (int, float) and 0 <= value <= maximum
        if not valid:
            raise ValueError(f"打标结果超出选项或范围：{qid}")


def compile_questions_file(taxonomy_path: Path, output_path: Path) -> tuple[Path, dict[str, QuestionMeta]]:
    """Compile taxonomy JSON into a reusable Decisions API body JSON file atomically."""
    body, metas = load_and_adapt_taxonomy(taxonomy_path)
    payload = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=output_path.parent,
            prefix=f".{output_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = Path(tmp_file.name)
            tmp_file.write(payload)
        os.replace(tmp_path, output_path)
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
    return output_path, metas
