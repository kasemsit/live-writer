#!/usr/bin/env bash
# Live Writer installer for Linux and macOS. Run from the unzipped release folder:
#   ./install.sh
# 1. installs the .vsix (the CSS theme ships inside it and switches on by itself)
# 2. copies the Claude Code hooks to ~/.claude/hooks/
# 3. registers them in ~/.claude/settings.json (other settings kept):
#    live-preview-selection.py  passes the Live Preview selection to Claude
#    live-writer-rejections.py  tells Claude which of its changes the user rejected
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
VSIX="$(ls "$HERE"/live-writer-*.vsix 2>/dev/null | head -1)"
[ -n "$VSIX" ] || { echo "No .vsix next to install.sh" >&2; exit 1; }

if command -v code >/dev/null; then
  # Earlier names of this extension, and the upstream it forks: one Live Writer only.
  for old in t-shoot.markdown-live-preview-editor local.markdown-live-preview-editor-claude; do
    code --uninstall-extension "$old" >/dev/null 2>&1 || true
  done
  code --install-extension "$VSIX" --force
else
  echo "VS Code 'code' command not found: install $(basename "$VSIX") by hand (Extensions > ... > Install from VSIX)." >&2
fi

mkdir -p "$HOME/.claude/hooks"
cp "$HERE"/hooks/*.py "$HOME/.claude/hooks/"

python3 - <<'EOF'
import json, os
p = os.path.expanduser("~/.claude/settings.json")
d = json.load(open(p, encoding="utf-8")) if os.path.exists(p) else {}
hooks = d.setdefault("hooks", {})
# (event, matcher, script). The rejection hook also runs after file tools, so
# Claude hears of a rejection in the middle of a turn, before it edits again.
WANT = [
    ("UserPromptSubmit", None, "live-preview-selection.py"),
    ("UserPromptSubmit", None, "live-writer-rejections.py"),
    ("PostToolUse", "Read|Edit|MultiEdit|Write", "live-writer-rejections.py"),
]
changed = False
for event, matcher, script in WANT:
    entries = hooks.setdefault(event, [])
    if any(script in h.get("command", "") for e in entries for h in e.get("hooks", [])):
        continue
    entry = {"hooks": [{"type": "command", "command": f"python3 ~/.claude/hooks/{script}", "timeout": 5}]}
    if matcher:
        entry = {"matcher": matcher, **entry}
    entries.append(entry)
    changed = True
    print(f"Hook registered: {event} {script}")
if changed:
    json.dump(d, open(p, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
else:
    print("Hooks already registered in", p)
EOF

echo
echo "Done. Reload VS Code and start a new Claude Code session."
echo "Check: select text in a Live Preview, then ~/.claude/live-preview-selection.json should update."
