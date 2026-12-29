#!/usr/bin/env bash
# Offline test against tests/mock_site (games.json, same shape as the real feed).
#  1. per-person routing: each person only gets lines matching their venues/levels/snooze; paused gets nothing
#  2. same page again: no repeat alerts
#  3. probe: reads every venue tab with levels
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=8765
DATA=$(mktemp -d)
python3 -m http.server "$PORT" --directory tests/mock_site >/dev/null 2>&1 &
SRV=$!; trap 'kill $SRV' EXIT; sleep 1

cat > "$DATA/users.json" <<'JSON'
[
  {"quiet":{"on":false},"id":"jon","name":"Jon","topic":"t","paused":false,"snooze":[],
   "rules":[{"venue":"LGA","levels":[]},{"venue":"Beacon","levels":["Advanced Intermediate"]}]},
  {"quiet":{"on":false},"id":"sam","name":"Sam","topic":"t","paused":false,"snooze":["12/04"],
   "rules":[{"venue":"BrandeisFri","levels":[]},{"venue":"BrandeisSun","levels":["Advanced"]}]},
  {"quiet":{"on":false},"id":"kai","name":"Kai","topic":"t","paused":true,"snooze":[],
   "rules":[{"venue":"LGA","levels":[]}]}
]
JSON
export NYU_NOTIFY_DRY=1 NYU_API_URL="http://localhost:$PORT/games.json" NYU_DATA_DIR="$DATA" NYU_USERS_FILE="$DATA/users.json"

echo "== 0. first run re-baselines silently"; OUT0=$(python3 bot.py); echo "$OUT0"
python3 - "$DATA/state.json" <<'PY'
import json,sys; p=sys.argv[1]; s=json.load(open(p)); s["last_seen"]={}; json.dump(s,open(p,"w"))
PY
echo "== 1. alert run";         OUT1=$(python3 bot.py); echo "$OUT1"
echo "== 2. repeat (no alert)"; OUT2=$(python3 bot.py); echo "$OUT2"
echo "== 3. probe";             OUT3=$(NYU_MODE=probe python3 bot.py); echo "$OUT3"

fail() { echo "FAIL: $1"; exit 1; }
grep -q "NOTIFY" <<<"$OUT0"                                          && fail "re-baseline run should be silent"
J=$(grep "NOTIFY\[jon\]" <<<"$OUT1" || true); S=$(grep "NOTIFY\[sam\]" <<<"$OUT1" || true)
grep -q "LaGuardia · Fri 11/20 7pm Intermediate · Court 2: 1 open" <<<"$J" || fail "jon LGA 1"
grep -q "LaGuardia · Fri 12/04 7pm Intermediate · Court 2: 4 open" <<<"$J" || fail "jon LGA 4"
grep -q "Beacon · Fri 11/20 7pm Advanced Intermediate · Court 2: 2 open" <<<"$J" || fail "jon Beacon AI"
grep -q "Beacon · Fri 11/20 7pm Advanced · Court 1" <<<"$J"              && fail "jon should not get plain Advanced"
grep -q "Brandeis" <<<"$J"                                            && fail "jon should not get Brandeis"
grep -q "Brandeis · Fri 11/20 7pm Intermediate · Court 1: 6+ open" <<<"$S" || fail "sam Brandeis Fri (Yes=6+)"
grep -q "12/04" <<<"$S"                                               && fail "sam snoozed 12/04"
grep -q "Brandeis · Sun 11/22 7pm Advanced: 3 open" <<<"$S"               || fail "sam Brandeis Sun Advanced"
grep -q "LaGuardia" <<<"$S"                                           && fail "sam should not get LGA"
grep -q "NOTIFY\[kai\]" <<<"$OUT1"                                    && fail "paused kai got an alert"
grep -q "no new openings" <<<"$OUT2"                                  || fail "repeat run re-alerted"
grep -q "\[venue Clinics\] 1 sessions; levels=\['Beginner Clinic'\]" <<<"$OUT3" || fail "probe clinics"
grep -q "\[venue W50\] 1 sessions" <<<"$OUT3"                          || fail "probe W50"
python3 - "$DATA" <<'PY2' || fail "catalog.json / alert stats not written"
import json,sys; d=sys.argv[1]
assert "LGA" in json.load(open(d+"/catalog.json"))["venues"]
st=json.load(open(d+"/state.json"))["stats"]; assert len(st)==2 and all(v["pushes"]==1 for v in st.values()), st
PY2
echo "== 4. feed down: silent, keeps last_seen, records scan_fail; clears on recovery"
OUT4=$(NYU_API_URL="http://localhost:$PORT/nope.json" python3 bot.py); echo "$OUT4"
grep -q "NOTIFY" <<<"$OUT4" && fail "alerted with the feed down"
python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); assert s["scan_fail"]["since"] and s["last_seen"]' "$DATA/state.json" || fail "scan_fail not recorded"
OUT5=$(python3 bot.py)
grep -q "NOTIFY" <<<"$OUT5" && fail "re-alerted after recovery"
python3 -c 'import json,sys; assert "scan_fail" not in json.load(open(sys.argv[1]))' "$DATA/state.json" || fail "scan_fail not cleared"
echo PASS
