#!/usr/bin/env python3
"""Ops diag probe (dispatch-only):
1. Candidate-token REAL write probe — writes the Space secret
   TELEGRAM_BOT_POLLING=1 (the SAME value sync-hf-secrets forces, so the
   write is functionally a no-op) to prove/disprove Space write access.
2. Optionally deletes ONE Space variable (collision fix) using the OLD
   token via the official huggingface_hub client (correct endpoint).
3. Prints the resulting Space variables snapshot.
NEVER prints token values."""
import json
import os
import sys

try:
    from huggingface_hub import HfApi
except ImportError:
    print("huggingface_hub not installed")
    sys.exit(0)

SPACE = "ahmdelbaz28/AHMDRTAP"
cand = os.environ.get("HF_TOKEN_CANDIDATE", "")
old = os.environ.get("HF_TOKEN", "")
var = os.environ.get("VAR_TO_DELETE", "")

if cand:
    try:
        HfApi(token=cand).add_space_secret(SPACE, "TELEGRAM_BOT_POLLING", "1")
        print("CANDIDATE_TOKEN_WRITE=OK (idempotent TELEGRAM_BOT_POLLING=1 written)")
    except Exception as e:  # noqa: BLE001
        print("CANDIDATE_TOKEN_WRITE=NO -", str(e)[:250])

if var and old:
    try:
        HfApi(token=old).delete_space_variable(SPACE, var)
        print("VARIABLE_DELETE=OK", var)
    except Exception as e:  # noqa: BLE001
        print("VARIABLE_DELETE=NO -", str(e)[:250])

if old:
    try:
        snap = HfApi(token=old).get_space_variables(SPACE)
        compact = {k: v.value for k, v in getattr(snap, "variables", {}).items()} \
            if hasattr(snap, "variables") else dict(snap)
        print("VARIABLES_NOW=", json.dumps(compact)[:500])
    except Exception as e:  # noqa: BLE001
        print("VARIABLES_LIST=NO -", str(e)[:250])
