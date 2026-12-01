#!/usr/bin/env python3
"""Claude Code hook (UserPromptSubmit and PostToolUse): tell Claude which
changes the user rejected in Live Writer's tracked changes (✗ / Reject all).

Claude sees only the file on disk, so without this it learns of a rejection by
finding its change gone, and writes it again. The extension appends each
rejection to ~/.claude/live-writer-rejections.json
(src/editor/features/rejections.ts). This hook:
- tells each session once, at its next tool call or the user's next prompt,
  so Claude hears of it in the middle of a turn too;
- tells only sessions whose transcript names the file: a rejection concerns
  whichever session changed that file, and a session started afterwards is
  not told;
- ignores rejections older than 6 hours;
- shows the user a one-line notice (systemMessage).
"""
import json, os, sys, time

HOME = os.path.expanduser("~/.claude")
LOG = os.path.join(HOME, "live-writer-rejections.json")
SENT = os.path.join(HOME, "live-writer-rejections.sent.json")
MAX_AGE_MS = 6 * 3600 * 1000
MAX_ITEMS = 30
MAX_CHARS = 8000

try:
    hook = json.load(sys.stdin)
except Exception:
    hook = {}
event = hook.get("hook_event_name") or "UserPromptSubmit"
session = str(hook.get("session_id") or "")

try:
    entries = json.load(open(LOG, encoding="utf-8"))
except Exception:
    sys.exit(0)
now = time.time() * 1000
entries = [e for e in entries if isinstance(e, dict) and e.get("id") and now - e.get("time", 0) < MAX_AGE_MS]
try:
    sent = json.load(open(SENT, encoding="utf-8"))
    if not isinstance(sent, dict):
        sent = {}
except Exception:
    sent = {}
seen = set(sent.get(session, {}).get("ids", []))
todo = [e for e in entries if e["id"] not in seen]
if not todo:
    sys.exit(0)


def named_in_transcript(paths):
    """The paths the session's transcript names; all of them when it cannot be read."""
    tp = hook.get("transcript_path")
    try:
        data = open(tp, encoding="utf-8", errors="ignore").read() if tp else None
    except Exception:
        data = None
    if data is None:
        return set(paths)
    return {p for p in paths if p in data or json.dumps(p, ensure_ascii=False)[1:-1] in data}


relevant = named_in_transcript({e.get("file", "") for e in todo})
tell = [e for e in todo if e.get("file", "") in relevant]

# Every entry looked at is settled for this session, told or not, so the
# transcript is read once per rejection rather than at every tool call.
if session:
    ids = [e["id"] for e in entries if e["id"] in seen or e in todo]
    sent[session] = {"ids": ids, "time": int(time.time())}
    sent = dict(sorted(sent.items(), key=lambda kv: kv[1].get("time", 0))[-50:])
    try:
        tmp = SENT + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(sent, f)
        os.replace(tmp, SENT)
    except Exception:
        pass
if not tell:
    sys.exit(0)

q = lambda s: json.dumps(s, ensure_ascii=False)
lines = []
for e in tell[:MAX_ITEMS]:
    item = (f"- {e.get('file')}, line {e.get('line')}: removed {q(e.get('removed', ''))}, "
            f"restored {q(e.get('restored', ''))}. The line now reads: {q(e.get('context', ''))}")
    if not e.get("saved", True):
        item += " (not saved yet: the file on disk may still hold the rejected text)"
    lines.append(item)
if len(tell) > MAX_ITEMS:
    lines.append(f"- … and {len(tell) - MAX_ITEMS} more; re-read the files.")
body = "\n".join(lines)
if len(body) > MAX_CHARS:
    body = body[:MAX_CHARS] + "\n- … (cut; re-read the files)"
context = (
    "The user REJECTED these changes in Live Writer's tracked changes (✗ / Reject all) and restored the earlier text. "
    "If you made them, the user does not want them: do not make them again, and do not restore them because the file "
    "no longer matches what you wrote. If you still think one is needed, ask the user first. "
    "Re-read a file before editing it again.\n" + body
)
files = sorted({os.path.basename(e.get("file", "")) for e in tell})
notice = f"Live Writer: told Claude about {len(tell)} rejected change{'s' if len(tell) != 1 else ''} in {', '.join(files)}"
print(json.dumps({
    "systemMessage": notice,
    "hookSpecificOutput": {"hookEventName": event, "additionalContext": context},
}, ensure_ascii=False))
