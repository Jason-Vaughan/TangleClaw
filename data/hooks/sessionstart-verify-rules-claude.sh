#!/bin/bash
# TangleClaw check of the startup-rules files (#4424).
#
# The rules hooks beside this one print the project's rule files at every start,
# clear and compaction. This hook asks TangleClaw whether those files hold the
# rules in force and says so in one short text. It compares files: it does not
# say what another hook printed, that anyone read it, or that a launch was
# attested. Whenever the answer is not a plain match it points at `tc rules`.
#
# Always exits 0 and always prints one complete payload. It asks once, with a
# limit of two seconds for everything curl does, so that the whole hook stays
# under three. It reads nothing from stdin: the check is the same whatever
# event fired it.
#
# The answer is one line of fixed fields (lib/rules-check.js, answerLine). It is
# held whole against one pattern per result, and the sentences below are this
# script's own, so nothing the server sends has to be escaped for JSON. Whatever
# does not fit, a second line or a cut-off answer included, is unknown.
#
# The name must not begin with `sessionstart-rules-`: TangleClaw counts the
# hooks with that name to know how many rule files have a reader.

set -u
LC_ALL=C

UNUSABLE='TangleClaw gave no usable answer in time'
AT_MATCH=40
AT_DETAIL=8

# Print the payload and end. $1: the text; it holds no quote and no backslash.
say() {
  printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$1"
  exit 0
}

# Say that nothing is known, and why. $1: the reason.
unknown() {
  say "Rule files check: unknown. $1. Run \`tc rules\` before you act."
}

# Write numbers out into NAMED. $1: how many there are, $2: the first of them,
# $3: the most that are sent, $4: what to put before each. Fails when the
# numbers do not rise or do not add up.
name_numbers() {
  local total="$1" limit="$3" previous=0 shown=0 number out=''
  local IFS=','
  for number in $2; do
    [ "$number" -gt "$previous" ] || return 1
    previous="$number"
    shown=$((shown + 1))
    out="${out:+$out, }$4$number"
  done
  if [ "$total" -gt "$limit" ]; then
    [ "$shown" -eq "$limit" ] || return 1
    out="$out and $((total - shown)) more"
  else
    [ "$shown" -eq "$total" ] || return 1
  fi
  NAMED="$out"
}

# Add one kind of difference to FOUND. $1: its name, $2: the field, $3: what to
# put before each number. An empty field adds nothing.
add_difference() {
  [ "$2" != '-' ] || return 0
  name_numbers "${2%%:*}" "${2#*:}" "$AT_DETAIL" "$3" || return 1
  FOUND="$FOUND $1: $NAMED."
}

API="${TANGLECLAW_API:-}"
PROJECT="${TANGLECLAW_PROJECT_ID:-}"
LAUNCH="${TANGLECLAW_LAUNCH_ID:-}"
API_FORM='^https?://[][A-Za-z0-9._:-]+/*$'
if ! [[ "$API" =~ $API_FORM && "$PROJECT" =~ ^[0-9]+$ && "$LAUNCH" =~ ^[A-Za-z0-9_-]+$ ]]; then
  unknown 'This session does not carry the address, project and launch TangleClaw gives a session it starts'
fi
while [ "${API%/}" != "$API" ]; do API="${API%/}"; done

# `-q` and `--noproxy` keep the user's curl settings and proxies out of it. `-k`:
# on an HTTPS install the certificate is mkcert's, which this shell has no reason
# to trust, and the connection is to the operator's own machine. No
# `x-tangleclaw-cli` header: the server records those as uses of `tc`.
# The size curl counted is compared below, because a shell drops NUL bytes.
OUT="$(
  set -o pipefail
  curl -q -s -k -g --noproxy '*' --max-time 2 \
    -H "x-tangleclaw-project-id: $PROJECT" -H "x-tangleclaw-launch-id: $LAUNCH" \
    -w '\n%{http_code} %{size_download}' --url "$API/api/tc/rules-check" 2>/dev/null | head -c 4096
)" || unknown "$UNUSABLE"

LINE="${OUT%$'\n'*}"
STATUS="${OUT##*$'\n'}"
case "$STATUS" in
  "200 ${#LINE}") ;;
  '403 '*) unknown 'TangleClaw did not verify this launch as the current session of its project' ;;
  '503 '*) unknown 'TangleClaw could not check just now' ;;
  *) unknown "$UNUSABLE" ;;
esac

ID='[1-9][0-9]{0,9}'
COUNT='[1-9][0-9]{0,5}'
TIME='([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
LIST="(-|$COUNT:$ID(,$ID){0,7})"
MATCH="^tc-rules-check 1 match $TIME (0 -|$COUNT $ID(,$ID){0,39}) [0-9a-f]{12} end$"
MISMATCH="^tc-rules-check 1 mismatch $TIME $LIST $LIST $LIST $LIST $LIST (whole|mixed) end$"

if [[ "$LINE" =~ $MATCH ]]; then
  # Only the characters of the pattern are left, so splitting at spaces is safe.
  set -- $LINE
  SCOPE='This compares files only, not what was printed or read.'
  if [ "$5" = '0' ]; then
    say "Rule files check: at ${4}Z no rule was in force, and the rule files on disk matched that, set digest $7. $SCOPE"
  fi
  name_numbers "$5" "$6" "$AT_MATCH" '#' || unknown "$UNUSABLE"
  say "Rule files check: at ${4}Z the rule files on disk matched the rules in force. Rules: $5 ($NAMED), set digest $7. $SCOPE"
fi

if [[ "$LINE" =~ $MISMATCH ]]; then
  set -- $LINE
  FOUND=''
  add_difference 'Not in the files' "$5" '#' \
    && add_difference 'Different text' "$6" '#' \
    && add_difference 'In the files but no longer in force' "$7" '#' \
    && add_difference 'Named in the files as not carried' "$8" '#' \
    && add_difference 'Files not there' "$9" '' \
    || unknown "$UNUSABLE"
  [ "${10}" != 'mixed' ] || FOUND="$FOUND The files are part new and part old."
  # A difference without anything that differs contradicts itself.
  [ -n "$FOUND" ] || unknown "$UNUSABLE"
  say "Rule files check: at ${4}Z the rule files on disk did not match the rules in force.$FOUND Run \`tc rules\` before you act."
fi

case "$LINE" in
  'tc-rules-check 1 unknown profile end') unknown 'The installed engine profile could not be read or is not the one TangleClaw ships' ;;
  'tc-rules-check 1 unknown settings end') unknown 'The registered hooks could not be read' ;;
  'tc-rules-check 1 unknown hooks end') unknown 'The registered rules hooks are not exactly the ones TangleClaw writes' ;;
  'tc-rules-check 1 unknown file end') unknown 'A rule file on disk could not be read' ;;
  'tc-rules-check 1 unknown layout end') unknown 'The rules are in the files, but the text around them is not the one this version writes' ;;
  'tc-rules-check 1 unknown size end') unknown 'A rule file is longer than one hook can hand over' ;;
esac
unknown "$UNUSABLE"
