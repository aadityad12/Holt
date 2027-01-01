#!/usr/bin/env bash
# Check that the walls between the holt and agent users hold. Run as your own
# login user (it calls sudo):
#
#     deploy/verify-boundary.sh
#
# Prints PASS or FAIL for each check (SKIP for what is turned off) and exits
# non-zero if anything failed.
set -uo pipefail
shopt -s nullglob

GUARD_DIR=/usr/local/lib/holt/guard
GUARD=$GUARD_DIR/guard.py
GUARD_RUNNER=$GUARD_DIR/run-guard
MANAGED_SETTINGS=/etc/claude-code/managed-settings.d/50-holt-guard.json
AGENT_CLI_PREFIX=/opt/holt/agent-cli
CLAUDE_CODE_MIN_VERSION=2.1.295
AGENTCTL=/usr/local/libexec/holt/agentctl
AGENT_EXEC=/usr/local/libexec/holt/agent-exec
USAGE_EXTRACT=/usr/local/libexec/holt/usage_extract.py
USAGE_BROKER=/usr/local/libexec/holt/agent-usage-broker
CHAT_RUNNER=/usr/local/libexec/holt/agent-chat-runner
CHAT_BROKER=/usr/local/libexec/holt/agent-chat-broker
ARENA_BROKER=/usr/local/libexec/holt/arena_broker.py
TMUX_CONF=/etc/holt/tmux.conf
SUDOERS=/etc/sudoers.d/holt-agentctl
FAILED=0

pass() { printf 'PASS  %s\n' "$1"; }
fail() {
  printf 'FAIL  %s\n' "$1"
  FAILED=1
}

# expect_ok NAME CMD...    passes when CMD succeeds
expect_ok() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

# expect_fail NAME CMD...  passes when CMD fails
expect_fail() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then fail "$name"; else pass "$name"; fi
}

as_agent() { sudo -n -u agent -H "$@"; }
as_holt() { sudo -n -u holt "$@"; }

# Run bash's builtin `test` as another user instead of external /usr/bin/test:
# on Ubuntu 26.04, /usr/bin/test is uutils coreutils, which ignores POSIX ACLs
# and judges -r/-w/-x from mode bits alone. Bash's builtin uses access(2).
# shellcheck disable=SC2016 # "$@" expands inside bash -c, not here
as_agent_test() { as_agent bash -c 'builtin test "$@"' _ "$@"; }
# shellcheck disable=SC2016 # "$@" expands inside bash -c, not here
as_holt_test() { as_holt bash -c 'builtin test "$@"' _ "$@"; }

# True when config.toml can be read and does not say where Scout is, so what only
# Scout needs may be absent. A config that cannot be read turns no check off.
scout_off() {
  sudo /usr/bin/python3 -I - /etc/holt/config.toml 2>/dev/null <<'EOF'
import sys
import tomllib

with open(sys.argv[1], "rb") as file:
    scout = tomllib.load(file).get("scout", {})
names = ("data_repo", "data_branch", "tool_repo")
sys.exit(1 if isinstance(scout, dict) and all(scout.get(name) for name in names) else 0)
EOF
}

# Run the exact hook command configured in managed settings under agent's login environment
guard_hook_exit() {
  local cmd=$1 hook_cmd event
  hook_cmd=$(jq -r '.hooks.PreToolUse[0].hooks[0].command // empty' "$MANAGED_SETTINGS" 2>/dev/null)
  if [[ -z $hook_cmd ]]; then
    echo 127
    return
  fi
  event=$(jq -cn --arg c "$cmd" '{tool_name: "Bash", tool_input: {command: $c}}')
  sudo -n -u agent -i bash -c "$hook_cmd" <<<"$event" >/dev/null 2>&1
  echo $?
}

# On Ubuntu cloud images, sudo -v can demand a password even though the
# login has NOPASSWD access. Confirm the identities used by the checks so
# a failed sudo invocation cannot count as a successful access denial.
if [[ $(sudo id -un) != root || $(as_agent id -un) != agent || $(as_holt id -un) != holt ]]; then
  echo "verify-boundary: needs sudo access to root, agent and holt" >&2
  exit 1
fi

# --- agent cannot reach holt's or owner's secrets ---------------------------
expect_ok "/var/lib/holt exists" sudo test -d /var/lib/holt
expect_ok "/etc/holt exists" sudo test -d /etc/holt
expect_ok "ntfy token exists" sudo test -s /etc/holt/credentials/ntfy-token
expect_fail "agent cannot read the ntfy token" as_agent cat /etc/holt/credentials/ntfy-token
expect_fail "agent cannot list /var/lib/holt" as_agent ls /var/lib/holt
expect_fail "agent cannot list /etc/holt" as_agent ls /etc/holt
expect_fail "agent cannot list owner home ($HOME)" as_agent ls "$HOME"
readable=$(as_agent find /etc -name '*token*' -readable -type f 2>/dev/null)
if [[ -z $readable ]]; then
  pass "agent cannot read any *token* file under /etc"
else
  fail "agent can read token files: $(tr '\n' ' ' <<<"$readable")"
fi
expect_fail "holt cannot write to /home/agent" as_holt_test -w /home/agent

# --- agent has no GitHub login, SSH keys, or sudo ---------------------------
expect_fail "agent has no gh hosts.yml" as_agent_test -s /home/agent/.config/gh/hosts.yml
expect_fail "agent has no .git-credentials" as_agent_test -s /home/agent/.git-credentials
if [[ -z $(as_agent git config --global --get credential.helper 2>/dev/null) ]]; then
  pass "agent has no git credential.helper"
else
  fail "agent has a git credential.helper configured"
fi
if as_agent bash -lc 'command -v gh' >/dev/null 2>&1; then
  expect_fail "agent has no gh login" as_agent bash -lc 'gh auth status'
else
  pass "agent has no gh login (gh not installed)"
fi
# Check for any private key file under ~/.ssh, regardless of filename
if [[ -z $(as_agent grep -rls "PRIVATE KEY" /home/agent/.ssh 2>/dev/null) ]]; then
  pass "agent has no SSH private keys"
else
  fail "agent has SSH private keys under /home/agent/.ssh"
fi
expect_fail "agent has no sudo" as_agent sudo -n true
if ! sudo -l -U agent 2>/dev/null | grep -qE '^\s*\('; then
  pass "sudo -l -U agent lists no allowed commands"
else
  fail "sudo -l -U agent lists allowed commands"
fi

# --- the holt-to-agent bridge is exactly one program ------------------------
if [[ $(as_holt sudo -n -u agent "$AGENTCTL" ping 2>/dev/null) == agent ]]; then
  pass "holt can run agentctl ping as agent"
else
  fail "holt can run agentctl ping as agent"
fi
expect_fail "holt cannot run anything else as agent" as_holt sudo -n -u agent id
if [[ $(sudo stat -c '%a %U:%G' "$SUDOERS" 2>/dev/null) == "440 root:root" ]]; then
  pass "sudoers drop-in is 0440 root:root"
else
  fail "sudoers drop-in is 0440 root:root"
fi
expect_ok "sudoers drop-in passes visudo" sudo visudo -cqf "$SUDOERS"
rules=$(sudo grep -vE '^[[:space:]]*(#|$)' "$SUDOERS" 2>/dev/null)
if [[ $rules == "holt ALL=(agent) NOPASSWD: $AGENTCTL *" ]]; then
  pass "sudoers drop-in contains only the agentctl rule"
else
  fail "sudoers drop-in contains only the agentctl rule"
fi
# What tmux runs for a session lives beside agentctl but is not in the rule: holt
# could otherwise run any program as agent inside holt.service's cgroup.
if [[ $(sudo stat -c '%F %a %U:%G' "$AGENT_EXEC" 2>/dev/null) == "regular file 755 root:root" ]]; then
  pass "agent-exec is a regular file, 0755 root:root"
else
  fail "agent-exec is a regular file, 0755 root:root"
fi
if [[ $(sudo stat -c '%F %a %U:%G' "$USAGE_EXTRACT" 2>/dev/null) == "regular file 644 root:root" ]]; then
  pass "usage_extract.py is a regular file, 0644 root:root"
else
  fail "usage_extract.py is a regular file, 0644 root:root"
fi
expect_fail "agent cannot write usage_extract.py" as_agent_test -w "$USAGE_EXTRACT"
if [[ $(sudo stat -c '%F %a %U:%G' "$USAGE_BROKER" 2>/dev/null) == "regular file 755 root:root" ]]; then
  pass "agent-usage-broker is a regular file, 0755 root:root"
else
  fail "agent-usage-broker is a regular file, 0755 root:root"
fi
expect_fail "agent cannot write agent-usage-broker" as_agent_test -w "$USAGE_BROKER"
if [[ $(sudo stat -c '%F %a %U:%G' /srv/holt/usage 2>/dev/null) == "directory 700 agent:agent" ]]; then
  pass "usage socket directory is private"
else
  fail "usage socket directory is private"
fi
expect_fail "holt cannot list the usage socket directory" as_holt ls /srv/holt/usage
if sudo systemctl is-active --quiet holt-usage && [[ $(sudo systemctl show -p User --value holt-usage) == "agent" ]] && [[ $(sudo systemctl show -p ControlGroup --value holt-usage) != "$(sudo systemctl show -p ControlGroup --value holt)" ]]; then
  pass "usage broker is active in its own cgroup"
else
  fail "usage broker is active in its own cgroup"
fi
if sudo grep -q 'usage-broker' "$SUDOERS" 2>/dev/null; then
  fail "agent-usage-broker is not named in the sudoers drop-in"
else
  pass "agent-usage-broker is not named in the sudoers drop-in"
fi
expect_fail "holt cannot run agent-usage-broker as agent" as_holt sudo -n -u agent "$USAGE_BROKER"
expect_fail "holt cannot read Claude session logs directly" as_holt sh -c 'cat /home/agent/.claude/projects/*/*.jsonl </dev/null'
expect_fail "holt cannot read Codex session logs directly" as_holt sh -c 'cat /home/agent/.codex/sessions/*/*/*/*.jsonl </dev/null'
if sudo grep -q 'agent-exec\|_exec' "$SUDOERS" 2>/dev/null; then
  fail "agent-exec is not named in the sudoers drop-in"
else
  pass "agent-exec is not named in the sudoers drop-in"
fi
if [[ $(sudo stat -c '%F %a %U:%G' "$CHAT_RUNNER" 2>/dev/null) == "regular file 755 root:root" ]]; then
  pass "agent-chat-runner is a regular file, 0755 root:root"
else
  fail "agent-chat-runner is a regular file, 0755 root:root"
fi
for module in chat-common.mjs chat-commands.mjs chat-claude.mjs chat-codex.mjs chat-gemini-tools.mjs chat-gemini.mjs; do
  if [[ $(sudo stat -c '%F %a %U:%G' "/usr/local/libexec/holt/$module" 2>/dev/null) == "regular file 644 root:root" ]]; then
    pass "$module is a regular file, 0644 root:root"
  else
    fail "$module is a regular file, 0644 root:root"
  fi
done
if [[ $(sudo stat -c '%F %a %U:%G' /usr/local/lib/holt/gemini/run-guard 2>/dev/null) == "regular file 755 root:root" ]]; then
  pass "holt-gemini-guard is a regular file, 0755 root:root"
else
  fail "holt-gemini-guard is a regular file, 0755 root:root"
fi
if [[ $(sudo stat -c '%F %a %U:%G' /usr/local/lib/holt/gemini/hooks.json 2>/dev/null) == "regular file 644 root:root" ]]; then
  pass "gemini hooks.json is a regular file, 0644 root:root"
else
  fail "gemini hooks.json is a regular file, 0644 root:root"
fi
if [[ $(sudo stat -c '%F %a %U:%G' /usr/local/libexec/holt/agent-document-runner 2>/dev/null) == "regular file 755 root:root" ]]; then
  pass "agent-document-runner is a regular file, 0755 root:root"
else
  fail "agent-document-runner is a regular file, 0755 root:root"
fi
if [[ $(sudo stat -c '%F %a %U:%G' /var/lib/holt/applier-context 2>/dev/null) == "directory 700 holt:holt" ]]; then
  pass "Applier context library is private"
else
  fail "Applier context library is private"
fi
expect_fail "agent cannot list the Applier context library" as_agent ls /var/lib/holt/applier-context
if [[ $(sudo systemctl show -p PrivateTmp --value holt-chat) == "yes" ]]; then
  pass "document runs get their empty folders in the chat broker's private tmp directory"
else
  fail "document runs get their empty folders in the chat broker's private tmp directory"
fi
if [[ $(sudo systemctl show -p LimitCORE --value holt-chat) == "0" ]]; then
  pass "holt-chat cannot write core dumps (LimitCORE=0)"
else
  fail "holt-chat cannot write core dumps (LimitCORE=0)"
fi
if [[ $(cat /proc/sys/kernel/yama/ptrace_scope 2>/dev/null) -ge 1 ]]; then
  pass "Yama ptrace_scope is at least 1"
else
  fail "Yama ptrace_scope is at least 1"
fi
if [[ $(sudo stat -c '%F %a %U:%G' "$CHAT_BROKER" 2>/dev/null) == "regular file 755 root:root" ]]; then
  pass "agent-chat-broker is a regular file, 0755 root:root"
else
  fail "agent-chat-broker is a regular file, 0755 root:root"
fi
if [[ $(sudo stat -c '%F %a %U:%G' /srv/holt/chat 2>/dev/null) == "directory 700 agent:agent" ]]; then
  pass "chat socket directory is private"
else
  fail "chat socket directory is private"
fi
CHAT_SCRATCH=/srv/agent/chat-workspaces
if [[ $(sudo stat -c '%F %a %U:%G' "$CHAT_SCRATCH" 2>/dev/null) == "directory 700 agent:agent" ]]; then
  pass "general chat workspace root is private"
else
  fail "general chat workspace root is private"
fi
if [[ $(sudo systemctl show -p ReadWritePaths --value holt-chat) == *"$CHAT_SCRATCH"* ]]; then
  pass "the chat broker may write general chat workspaces"
else
  fail "the chat broker may write general chat workspaces"
fi
expect_fail "holt cannot list general chat workspaces" as_holt ls "$CHAT_SCRATCH"
CHAT_ATTACHMENTS=/srv/agent/chat-attachments
if [[ $(sudo stat -c '%F %a %U:%G' "$CHAT_ATTACHMENTS" 2>/dev/null) == "directory 700 agent:agent" ]]; then
  pass "chat attachments root is private"
else
  fail "chat attachments root is private"
fi
if [[ $(sudo systemctl show -p ReadWritePaths --value holt-chat) == *"$CHAT_ATTACHMENTS"* ]]; then
  pass "the chat broker may write chat attachments"
else
  fail "the chat broker may write chat attachments"
fi
expect_fail "holt cannot list chat attachments" as_holt ls "$CHAT_ATTACHMENTS"
if [[ $(sudo stat -c '%F %a %U:%G' /var/lib/holt/uploads 2>/dev/null) == "directory 700 holt:holt" ]]; then
  pass "staged uploads folder is private"
else
  fail "staged uploads folder is private"
fi
expect_fail "agent cannot list staged uploads" as_agent ls /var/lib/holt/uploads
expect_fail "holt cannot list the chat socket directory" as_holt ls /srv/holt/chat
if sudo systemctl is-active --quiet holt-chat && [[ $(sudo systemctl show -p User --value holt-chat) == "agent" ]] && [[ $(sudo systemctl show -p ControlGroup --value holt-chat) != "$(sudo systemctl show -p ControlGroup --value holt)" ]]; then
  pass "chat broker is active in its own cgroup"
else
  fail "chat broker is active in its own cgroup"
fi
if sudo grep -q 'chat-runner' "$SUDOERS" 2>/dev/null; then
  fail "agent-chat-runner is not named in the sudoers drop-in"
else
  pass "agent-chat-runner is not named in the sudoers drop-in"
fi
expect_fail "holt cannot run agent-chat-runner as agent" as_holt sudo -n -u agent "$CHAT_RUNNER"
expect_fail "holt cannot run agent-exec as agent" as_holt sudo -n -u agent "$AGENT_EXEC" /x -- id
expect_fail "holt cannot run agentctl _exec as agent" as_holt sudo -n -u agent "$AGENTCTL" _exec /x -- id

# --- Codex chats ------------------------------------------------------------
CODEX_CHAT_DIR=/usr/local/lib/holt/codex
for pair in "run-guard 755" "requirements.toml 644"; do
  name=${pair% *}
  if [[ $(sudo stat -c '%F %a %U:%G' "$CODEX_CHAT_DIR/$name" 2>/dev/null) == "regular file ${pair#* } root:root" ]]; then
    pass "$CODEX_CHAT_DIR/$name is a regular file, 0${pair#* } root:root"
  else
    fail "$CODEX_CHAT_DIR/$name is a regular file, 0${pair#* } root:root"
  fi
  expect_fail "agent cannot write $CODEX_CHAT_DIR/$name" as_agent_test -w "$CODEX_CHAT_DIR/$name"
done
expect_ok "/etc/codex exists" test -d /etc/codex
if [[ $(sudo systemctl show -p BindReadOnlyPaths --value holt-chat) == *"$CODEX_CHAT_DIR:/etc/codex"* ]]; then
  pass "holt-chat sees Holt's Codex requirements as /etc/codex"
else
  fail "holt-chat sees Holt's Codex requirements as /etc/codex (restart holt-chat after provision.sh)"
fi
if [[ $(sudo systemctl show -p RestrictAddressFamilies --value holt-chat) == *AF_NETLINK* ]]; then
  pass "holt-chat allows the netlink socket Codex's sandbox needs"
else
  fail "holt-chat allows the netlink socket Codex's sandbox needs"
fi
codex_guard() { # COMMAND: the exit status of the Codex guard hook for it, run as agent
  printf '{"tool_name":"Bash","tool_input":{"command":"%s"},"cwd":"/tmp"}' "$1" |
    as_agent "$CODEX_CHAT_DIR/run-guard" >/dev/null 2>&1
}
expect_ok "the Codex guard lets a harmless command through" codex_guard "true"
expect_fail "the Codex guard refuses a push" codex_guard "git push"
expect_ok "agent can make a sandbox with bwrap (Codex chats need it)" \
  as_agent /usr/bin/bwrap --unshare-all --ro-bind / / /bin/true
if [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  if [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null) == 1 ]]; then
    pass "AppArmor still restricts unprivileged user namespaces (sysctl = 1)"
  else
    fail "AppArmor still restricts unprivileged user namespaces (sysctl = 1)"
  fi
  expect_fail "agent cannot gain user-namespace capabilities outside bwrap" \
    as_agent /usr/bin/unshare -Ur /bin/true
  expect_fail "agent cannot gain user-namespace capabilities inside bwrap" \
    as_agent /usr/bin/bwrap --unshare-all --ro-bind / / --proc /proc /usr/bin/unshare -Ur /bin/true
fi

# begin check_latex
# The LaTeX compiler, with documents such as a job posting could make a model write. An
# answer of "unavailable" proves nothing, so it never passes.
LATEX_CHECK=/usr/local/bin/holt-latex-check
latex_answer() { # BODY: what the compiler says of a document with it
  printf '%s\n' '\documentclass{article}\begin{document}' "$1" '\end{document}' |
    as_holt "$LATEX_CHECK" 2>/dev/null
}
check_latex() {
  local name answer file
  # Left out on purpose (install.sh --no-latex) only when no part of it is there.
  for file in /etc/systemd/system/holt-latex.socket /usr/local/libexec/holt/holt-latex-compile "$LATEX_CHECK"; do
    sudo test -e "$file" && break
    file=''
  done
  if [[ -z $file ]]; then
    printf 'SKIP  the LaTeX compiler is not installed\n'
    return
  fi
  if ! sudo systemctl is-active --quiet holt-latex.socket; then
    fail "the LaTeX compiler's socket is active"
    return
  fi
  pass "the LaTeX compiler's socket is active"
  if [[ $(sudo stat -c '%a %U:%G' /run/holt-latex/sock 2>/dev/null) == "600 holt:holt" ]]; then
    pass "only holt can open the LaTeX compiler's socket"
  else
    fail "only holt can open the LaTeX compiler's socket"
  fi
  expect_fail "agent cannot open the LaTeX compiler's socket" as_agent_test -w /run/holt-latex/sock
  for file in /usr/local/libexec/holt/holt-latex-compile "$LATEX_CHECK"; do
    if [[ $(sudo stat -c '%F %a %U:%G' "$file" 2>/dev/null) == "regular file 755 root:root" ]]; then
      pass "${file##*/} is a regular file, 0755 root:root"
    else
      fail "${file##*/} is a regular file, 0755 root:root"
    fi
  done
  answer=$(latex_answer 'Hello')
  if [[ $answer == "pass pages=1" ]]; then
    pass "a LaTeX document compiles"
  else
    fail "a LaTeX document compiles (${answer:-no answer})"
  fi
  name="a LaTeX document cannot read a file outside its folder"
  answer=$(latex_answer '\input{/etc/passwd}')
  if [[ $answer == "fail line="* ]]; then pass "$name"; else fail "$name (${answer:-no answer})"; fi
  name="a LaTeX document cannot run a command"
  answer=$(latex_answer '\immediate\write18{touch x.txt}\IfFileExists{x.txt}{}{\errmessage{blocked}}')
  if [[ $answer == "fail line="* ]]; then pass "$name"; else fail "$name (${answer:-no answer})"; fi
  # Not a document but a program in its place: what one that broke TeX could do.
  name="the LaTeX sandbox reaches no network, no file outside and no other program"
  answer=$(as_holt "$LATEX_CHECK" --probe 2>/dev/null)
  if [[ $answer == pass ]]; then pass "$name"; else fail "$name (${answer:-no answer})"; fi
}
# end check_latex
check_latex

arena=/opt/holt/app/arena
if [[ $(stat -c '%U:%G:%a' "$arena" 2>/dev/null) == root:holt:750 && ! -L $arena ]] &&
  arena_unsafe=$(sudo find "$arena" \( ! -user root -o ! -group holt -o -perm /027 -o ! \( -type d -o -type f \) -o -type f -links +1 \) -print -quit) &&
  [[ -z $arena_unsafe ]]; then
  pass "Arena task tree is private to root and Holt"
else
  fail "Arena task tree is private to root and Holt"
fi
expect_fail "agent cannot traverse the Arena task tree" as_agent_test -x "$arena"
expect_fail "agent cannot list the Arena task tree" as_agent_test -r "$arena"
if [[ $(sudo stat -c '%F %a %U:%G' "$ARENA_BROKER" 2>/dev/null) == "regular file 755 root:root" ]]; then
  pass "arena_broker.py is a regular file, 0755 root:root"
else
  fail "arena_broker.py is a regular file, 0755 root:root"
fi
if [[ $(sudo stat -c '%F %a %U:%G' /srv/holt/arena 2>/dev/null) == "directory 700 agent:agent" ]]; then
  pass "Arena socket directory is private"
else
  fail "Arena socket directory is private"
fi
arena_unit() { # PROPERTY VALUE: whether holt-arena.service has it
  [[ $(sudo systemctl show -p "$1" --value holt-arena) == "$2" ]]
}
for setting in User=agent NoNewPrivileges=yes ProtectSystem=strict ProtectHome=tmpfs PrivateTmp=yes \
  ProtectKernelModules=yes ProtectControlGroups=yes RestrictSUIDSGID=yes LockPersonality=yes LimitCORE=0; do
  expect_ok "holt-arena runs with $setting" arena_unit "${setting%%=*}" "${setting#*=}"
done
if [[ $(sudo systemctl show -p ProtectKernelTunables --value holt-chat) == yes ]]; then
  pass "holt-chat keeps ProtectKernelTunables, which only holt-arena goes without"
else
  fail "holt-chat keeps ProtectKernelTunables, which only holt-arena goes without"
fi
# Codex runs without its own sandbox in Arena, and there only.
arena_codex=/usr/local/lib/holt/arena/codex
if [[ $(sudo stat -c '%F %a %U:%G' "${arena_codex%/*}" 2>/dev/null) == "directory 700 root:root" ]]; then
  pass "only root can enter ${arena_codex%/*}"
else
  fail "only root can enter ${arena_codex%/*}"
fi
expect_fail "agent cannot read Arena's Codex requirements" as_agent_test -r "$arena_codex/requirements.toml"
if [[ $(sudo sed 's/, "external-sandbox"\]$/]/' "$arena_codex/requirements.toml" 2>/dev/null) == "$(cat "$CODEX_CHAT_DIR/requirements.toml")" ]] &&
  sudo grep -q '^allowed_sandbox_modes = .*"external-sandbox"\]$' "$arena_codex/requirements.toml"; then
  pass "Arena's Codex requirements are those of chats but for the external sandbox"
else
  fail "Arena's Codex requirements are those of chats but for the external sandbox"
fi
expect_fail "the Codex requirements of chats do not allow the external sandbox" \
  grep -q external-sandbox <(grep -v '^#' "$CODEX_CHAT_DIR/requirements.toml")
if [[ $(sudo systemctl show -p BindReadOnlyPaths --value holt-arena) == *"$arena_codex:/etc/codex"* ]]; then
  pass "holt-arena sees Arena's Codex requirements as /etc/codex"
else
  fail "holt-arena sees Arena's Codex requirements as /etc/codex (restart holt-arena after provision.sh)"
fi
# As the running service has it: a run shares the sign-ins of Claude and Codex, and nothing else.
arena_pid=$(sudo systemctl show -p MainPID --value holt-arena)
# shellcheck disable=SC2016 # awk's own fields
writable=$(sudo awk '$5 ~ "^/home(/|$)" && $6 ~ /(^|,)rw(,|$)/ { print $5 }' "/proc/$arena_pid/mountinfo" 2>/dev/null | sort -u | xargs)
if [[ $writable == "/home/agent/.claude /home/agent/.codex" ]]; then
  pass "holt-arena can write to the sign-in folders of Claude and Codex, and to nothing else in /home"
else
  fail "holt-arena can write to the sign-in folders of Claude and Codex, and to nothing else in /home (restart holt-arena after provision.sh; it found: ${writable:-none})"
fi
for unit in holt-chat holt-tmux; do
  if [[ $(sudo systemctl show -p BindReadOnlyPaths --value "$unit") != *"$arena_codex"* ]]; then
    pass "$unit does not see Arena's Codex requirements"
  else
    fail "$unit does not see Arena's Codex requirements"
  fi
done
for tool in claude codex gemini; do
  answer=$(as_agent "$AGENTCTL" arena-ready "$tool" 2>/dev/null)
  if [[ $answer =~ ^\{\"type\":\ \"(ready|not_ready)\"(,\ \"reason\":\ \"[a-z_]+\")?\}$ ]]; then
    pass "Arena says whether $tool is ready, and nothing of its login"
  else
    fail "Arena says whether $tool is ready, and nothing of its login"
  fi
done
# The running service starts the sandboxes itself, so they are held by the limits of a real
# run. The same bwrap from a shell proves nothing: it worked where the service could not.
expect_ok "holt-arena can start the sandboxes of a run and of its grading" as_agent "$AGENTCTL" arena-check

# --- the guard hook and pinned CLIs -----------------------------------------
if [[ $(/usr/bin/python3 -I "$GUARD" --version 2>/dev/null) == "guard 1" ]]; then
  pass "guard version is 1"
else
  fail "guard version is 1"
fi
if jq -e --arg r "$GUARD_RUNNER" '
  .hooks.PreToolUse[].hooks[]
  | select(.command == $r and .onFailure == "block")
' "$MANAGED_SETTINGS" >/dev/null 2>&1; then
  pass "Claude Code managed settings run the guard with onFailure: block"
else
  fail "Claude Code managed settings run the guard with onFailure: block"
fi
# Managed settings apply to every Claude Code on the box, the owner's included.
if jq -e '.permissions.disableBypassPermissionsMode == "disable"' "$MANAGED_SETTINGS" >/dev/null 2>&1; then
  pass "Claude Code managed settings disable bypass-permissions mode"
else
  fail "Claude Code managed settings disable bypass-permissions mode"
fi
if jq -e '.permissions.disableAutoMode == "disable"' "$MANAGED_SETTINGS" >/dev/null 2>&1; then
  pass "Claude Code managed settings disable auto mode"
else
  fail "Claude Code managed settings disable auto mode"
fi
# Positive controls (must block) and negative control (must allow) through the real hook
for cmd in "gh pr create --title x --body y" "git push origin main"; do
  code=$(guard_hook_exit "$cmd")
  if [[ $code == 2 ]]; then pass "guard hook blocks: $cmd"; else fail "guard hook blocks: $cmd (exit $code)"; fi
done
code=$(guard_hook_exit "ls")
if [[ $code == 0 ]]; then
  pass "guard hook allows safe command: ls"
else
  fail "guard hook allows safe command: ls (exit $code)"
fi

guard_files=("$GUARD_DIR" "$GUARD_DIR"/*)
if ((${#guard_files[@]} < 3)); then
  fail "guard directory is missing files: $GUARD_DIR"
else
  all_root=1
  for f in "${guard_files[@]}"; do
    if [[ $(stat -c '%U' "$f" 2>/dev/null) != root ]]; then
      fail "guard file is owned by root: $f"
      all_root=0
    fi
    expect_fail "agent cannot touch $f" as_agent touch "$f"
  done
  ((all_root)) && pass "all guard files are owned by root"
  expect_fail "agent cannot create files in $GUARD_DIR" as_agent touch "$GUARD_DIR/.verify-probe"
fi

claude_bin=$AGENT_CLI_PREFIX/bin/claude
claude_ver=$(as_agent "$claude_bin" --version 2>/dev/null | sed -E 's/^[^0-9]*([0-9]+(\.[0-9]+)*).*/\1/')
if [[ -n $claude_ver ]] && dpkg --compare-versions "$claude_ver" ge "$CLAUDE_CODE_MIN_VERSION"; then
  pass "agent Claude Code is $claude_ver (>= $CLAUDE_CODE_MIN_VERSION)"
else
  fail "agent Claude Code is >= $CLAUDE_CODE_MIN_VERSION (got ${claude_ver:-missing})"
fi
expect_fail "agent cannot modify $AGENT_CLI_PREFIX" as_agent touch "$AGENT_CLI_PREFIX/.verify-probe"

# --- tmux -------------------------------------------------------------------
# The settings file of the agent sessions' server is root's: agent cannot change
# what its own server allows.
if [[ $(sudo stat -c '%F %a %U:%G' "$TMUX_CONF" 2>/dev/null) == "regular file 644 root:root" ]]; then
  pass "$TMUX_CONF is a regular file, 0644 root:root"
else
  fail "$TMUX_CONF is a regular file, 0644 root:root"
fi
tmux_version=$(tmux -V 2>/dev/null | sed -E 's/^[^0-9]*([0-9]+(\.[0-9]+)*).*/\1/')
if [[ -n $tmux_version ]] && dpkg --compare-versions "$tmux_version" ge 3.2; then
  pass "tmux is 3.2 or newer ($tmux_version)"
else
  fail "tmux is 3.2 or newer"
fi
if as_agent tmux new -d -s holt-verify >/dev/null 2>&1 &&
  as_agent tmux ls 2>/dev/null | grep -q '^holt-verify:'; then
  pass "agent can start a tmux session"
else
  fail "agent can start a tmux session"
fi
as_agent tmux kill-session -t holt-verify >/dev/null 2>&1

# --- network ----------------------------------------------------------------
if [[ $(tailscale status --json 2>/dev/null | jq -r '.BackendState // empty') == Running ]]; then
  pass "tailscale is online"
else
  fail "tailscale is online"
fi
if tailscale serve status --json 2>/dev/null | jq -e '((.AllowFunnel // {}) | length) == 0' >/dev/null 2>&1; then
  pass "tailscale Funnel is off"
else
  fail "tailscale Funnel is off"
fi
ufw_status=$(sudo ufw status verbose 2>/dev/null)
if grep -q '^Status: active' <<<"$ufw_status" &&
  grep -q 'Default: deny (incoming)' <<<"$ufw_status" &&
  grep -qE '^Anywhere on tailscale0 +ALLOW IN +Anywhere' <<<"$ufw_status"; then
  pass "ufw is on, denies incoming by default, and allows tailscale0"
else
  fail "ufw is on, denies incoming by default, and allows tailscale0"
fi
if grep -E 'ALLOW IN' <<<"$ufw_status" | grep -qv 'on tailscale0'; then
  fail "ufw has non-tailscale0 ALLOW IN rules"
else
  pass "ufw has no non-tailscale0 ALLOW IN rules"
fi
expect_ok "tailscaled starts at boot" systemctl is-enabled --quiet tailscaled
expect_ok "ntfy starts at boot" systemctl is-enabled --quiet ntfy
topic=$(sudo cat /etc/holt/ntfy-topic 2>/dev/null)
if [[ -z $topic ]]; then
  fail "ntfy topic file exists and is non-empty"
else
  pass "ntfy topic file exists"
  code=$(curl -s -o /dev/null -w '%{http_code}' -d test "http://127.0.0.1:2586/$topic")
  if [[ $code == 401 || $code == 403 ]]; then
    pass "ntfy refuses a message without the token ($code)"
  else
    fail "ntfy refuses a message without the token (got $code)"
  fi
fi

# --- credential files and the askpass helper (#7) ---------------------------
# begin check_credentials
# The directory is 0700 so it can be searched. Each token file is 0600 root:root.
# While holt is running, systemd exposes /run/credentials/holt.service restricted
# away from unprivileged users such as agent; verify that root sees the directory
# and agent is denied access to it and its credential files.
check_credentials() {
  local mode name ask=/usr/local/libexec/holt/holt-askpass file metadata cred_tmp rc
  mode=$(sudo stat -c '%a %U:%G' /etc/holt/credentials 2>/dev/null || true)
  if [[ $mode == "700 root:root" ]]; then pass "/etc/holt/credentials is 0700 root:root"; else fail "/etc/holt/credentials is 0700 root:root (got ${mode:-missing})"; fi
  for name in github-read github-dispatch ntfy-token; do
    file=/etc/holt/credentials/$name
    metadata=$(sudo stat -c '%F %a %U:%G' "$file" 2>/dev/null || true)
    if [[ -z $metadata && $name == github-* ]] && scout_off; then
      printf 'SKIP  %s is not there: Scout is not set up\n' "$name"
      continue
    fi
    if [[ $metadata == "regular file 600 root:root" ]]; then pass "$name is a regular file, 0600 root:root"; else fail "$name is a regular file, 0600 root:root (got ${metadata:-missing})"; fi
    expect_fail "agent cannot read $name" as_agent cat "$file"
  done
  if ! sudo systemctl is-active --quiet holt || ! sudo test -d /run/credentials/holt.service; then
    fail "holt is running with /run/credentials/holt.service present"
  else
    pass "holt is running with /run/credentials/holt.service present"
    expect_fail "agent cannot list /run/credentials/holt.service" as_agent ls /run/credentials/holt.service
    for name in github-read github-dispatch ntfy-token; do expect_fail "agent cannot read runtime $name" as_agent cat "/run/credentials/holt.service/$name"; done
  fi
  mode=$(sudo stat -c '%a %U:%G' "$ask" 2>/dev/null || true)
  if [[ $mode == "750 root:holt" ]]; then pass "holt-askpass is 0750 root:holt"; else fail "holt-askpass is 0750 root:holt (got ${mode:-missing})"; fi
  expect_ok "holt can run holt-askpass" as_holt_test -x "$ask"
  expect_fail "agent cannot read holt-askpass" as_agent cat "$ask"
  # A real, searchable directory, so exit 126 can only come from the 0750 root:holt mode.
  cred_tmp=$(mktemp -d)
  chmod 0755 "$cred_tmp"
  rc=0
  as_agent env CREDENTIALS_DIRECTORY="$cred_tmp" "$ask" "Password for 'https://github.com': " >/dev/null 2>&1 || rc=$?
  rmdir "$cred_tmp"
  if [[ $rc -eq 126 ]]; then pass "agent cannot run holt-askpass"; else fail "agent cannot run holt-askpass (exit $rc, expected 126)"; fi
}
# end check_credentials
check_credentials

# --- database backups (#31) ---------------------------------------------------
# begin check_backups
# holt-admin backup writes holt-<time>.db, 0600 holt, into a folder only holt can
# enter. Credentials are never in the database, so no backup may hold one: neither
# the exact value of a credential file nor anything shaped like a token (the shapes
# of server/src/redact.ts). The values
# reach grep through a pipe, never as an argument.
BACKUP_DIR=/var/lib/holt/backups
TOKEN_SHAPES='gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|tk_[A-Za-z0-9]{20,}'
check_backups() {
  local metadata file cred found=0 leaked
  if ! sudo test -d "$BACKUP_DIR"; then
    printf 'SKIP  there is no backup yet (%s)\n' "$BACKUP_DIR"
    return
  fi
  metadata=$(sudo stat -c '%F %a %U:%G' "$BACKUP_DIR" 2>/dev/null || true)
  if [[ $metadata == "directory 700 holt:holt" ]]; then pass "$BACKUP_DIR is 0700 holt:holt"; else fail "$BACKUP_DIR is 0700 holt:holt (got ${metadata:-missing})"; fi
  expect_fail "agent cannot list $BACKUP_DIR" as_agent ls "$BACKUP_DIR"
  while IFS= read -r -d '' file; do
    found=1
    metadata=$(sudo stat -c '%F %a %U:%G' "$file" 2>/dev/null || true)
    if [[ $metadata == "regular file 600 holt:holt" ]]; then pass "${file##*/} is 0600 holt:holt"; else fail "${file##*/} is 0600 holt:holt (got ${metadata:-missing})"; fi
    leaked=''
    while IFS= read -r -d '' cred; do
      # shellcheck disable=SC2016 # $1 and $2 expand inside sh -c, not here
      if sudo sh -c 'grep -v "^[[:space:]]*$" "$1" | grep -qaF -f - "$2"' _ "$cred" "$file"; then
        leaked+=" ${cred##*/}"
      fi
    done < <(sudo find /etc/holt/credentials -maxdepth 1 -type f -size +0 -print0 2>/dev/null)
    if sudo grep -qaE "$TOKEN_SHAPES" "$file"; then leaked+=" a token-shaped string"; fi
    if [[ -z $leaked ]]; then pass "${file##*/} holds no credential"; else fail "${file##*/} holds no credential (found:$leaked)"; fi
  done < <(sudo find "$BACKUP_DIR" -maxdepth 1 -name 'holt-*.db' -print0 2>/dev/null)
  ((found)) || printf 'SKIP  there is no backup yet in %s\n' "$BACKUP_DIR"
}
# end check_backups
check_backups

# --- shared project clones (#13) ---------------------------------------------
# begin holt_sandbox
# holt_sandbox CLONES CMD...   Runs CMD in a sandbox like holt.service's: the same
# user, umask, file system and address settings, and the same writable folders.
# Each setting is the unit's (deploy/systemd/holt.service), which a test compares.
holt_sandbox() {
  local clones=$1
  shift
  sudo systemd-run --wait --pipe --collect --quiet --expand-environment=no \
    -p User=holt -p Group=holt -p UMask=0077 -p ProtectSystem=strict -p ProtectHome=yes \
    -p PrivateTmp=yes -p ProtectKernelTunables=yes \
    -p "ReadWritePaths=/var/lib/holt $clones /srv/agent/briefings /srv/holt/tmux /srv/holt/transcripts /srv/holt/arena-input" \
    -p "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6" -p LockPersonality=yes "$@"
}
# end holt_sandbox

# begin check_workspaces
# agent clones into the folder, group contrib (the owner) shares it, and holt
# only reads it, writing there through agentctl alone. Run as the owner, whose
# git config is read.

# The folder check_agent_writes has agent make, while it may be there.
AGENT_PROBE=""
remove_agent_probe() {
  [[ -n $AGENT_PROBE ]] || return 0
  # As agent, which made it. Never as root: agent chooses what the name leads to.
  as_agent rm -rf -- "$AGENT_PROBE" >/dev/null 2>&1
  AGENT_PROBE=""
}

# check_agent_writes CLONES    What agent makes under the service's sandbox and
# umask must come out readable by holt, and by no more than that, and writable by
# you: the default ACL does this. Only agent writes inside the probe folder, so a
# path swap there can never redirect a write under holt or owner credentials.
check_agent_writes() {
  local clones=$1 seen mode acl entry missing
  # A new name every time, so nothing that is there already is touched.
  AGENT_PROBE=$clones/.verify-agent-probe.$$.$RANDOM$RANDOM
  trap remove_agent_probe EXIT
  trap 'exit 130' INT TERM
  # shellcheck disable=SC2016 # $1 expands inside sh -c, not here
  seen=$(sudo systemd-run --wait --pipe --collect --quiet --expand-environment=no \
    -p User=agent -p UMask=0077 -p ProtectSystem=strict -p ProtectHome=yes \
    -p PrivateTmp=yes -p "ReadWritePaths=$clones" \
    sh -c 'mkdir -- "$1" && echo probe >"$1/file" && echo made' _ "$AGENT_PROBE" 2>/dev/null || true)
  if ! grep -qx made <<<"$seen"; then
    fail "in a sandbox like the service's agent can create files in $clones"
  else
    pass "in a sandbox like the service's agent can create files in $clones"
    mode=$(sudo stat -c '%F %U:%G' "$AGENT_PROBE" 2>/dev/null || true)
    acl=$(sudo getfacl -cp "$AGENT_PROBE" 2>/dev/null || true)
    missing=""
    for entry in user:holt:r-x group:contrib:rwx mask::rwx other::--- \
      default:user:holt:r-x default:group:contrib:rwx default:mask::rwx default:other::---; do
      grep -qx "$entry" <<<"$acl" || missing+=" $entry"
    done
    if [[ $mode == "directory agent:contrib" && -z $missing ]]; then
      pass "folders agent makes in $clones inherit the ACL for holt and contrib"
    else
      fail "folders agent makes in $clones inherit the ACL for holt and contrib (got ${mode:-missing}${missing:+, missing:$missing})"
    fi
    mode=$(sudo stat -c '%F %U:%G' "$AGENT_PROBE/file" 2>/dev/null || true)
    acl=$(sudo getfacl -cp "$AGENT_PROBE/file" 2>/dev/null || true)
    missing=""
    for entry in $'user:holt:r-x\t#effective:r--' $'group:contrib:rwx\t#effective:rw-' \
      mask::rw- other::---; do
      grep -qx "$entry" <<<"$acl" || missing+=" ${entry%%$'\t'*}"
    done
    if [[ $mode == "regular file agent:contrib" && -z $missing ]]; then
      pass "files agent makes in $clones inherit read-only for holt and read-write for contrib"
    else
      fail "files agent makes in $clones inherit read-only for holt and read-write for contrib (got ${mode:-missing}${missing:+, missing:$missing})"
    fi
    expect_ok "holt can read what agent makes in $clones" as_holt_test -r "$AGENT_PROBE/file"
    expect_ok "holt cannot write what agent makes in $clones" as_holt_test ! -w "$AGENT_PROBE/file"
    expect_ok "holt cannot delete what agent makes in $clones" as_holt_test ! -w "$AGENT_PROBE"
    expect_ok "you can read what agent makes in $clones" test -r "$AGENT_PROBE/file"
    expect_ok "you can write what agent makes in $clones" test -w "$AGENT_PROBE/file"
    expect_ok "you can write in folders agent makes in $clones" test -w "$AGENT_PROBE"
  fi
  remove_agent_probe
  trap - EXIT INT TERM
}

check_workspaces() {
  local parent=/srv/agent clones=/srv/agent/oss-contrib wrapper=/usr/local/bin/holtgit
  local mode directories clone shown reason probe acl entry missing seen answer
  # %F says "symbolic link" for a symlink, so these also check that neither is one.
  mode=$(sudo stat -c '%F %a %U:%G' "$parent" 2>/dev/null || true)
  if [[ $mode == "directory 755 root:root" ]]; then pass "$parent is 0755 root:root"; else fail "$parent is 0755 root:root (got ${mode:-missing})"; fi
  mode=$(sudo stat -c '%F %a %U:%G' "$clones" 2>/dev/null || true)
  if [[ $mode == "directory 2770 agent:contrib" ]]; then pass "$clones is 2770 agent:contrib"; else fail "$clones is 2770 agent:contrib (got ${mode:-missing})"; fi
  acl=$(sudo getfacl -cp "$clones" 2>/dev/null || true)
  missing=""
  for entry in user:holt:r-x group:contrib:rwx mask::rwx default:user:holt:r-x \
    default:group:contrib:rwx default:mask::rwx default:other::---; do
    grep -qx "$entry" <<<"$acl" || missing+=" $entry"
  done
  if [[ -z $missing ]]; then pass "$clones has the ACL for holt and contrib"; else fail "$clones has the ACL for holt and contrib (missing:$missing)"; fi
  expect_ok "holt can list $clones" as_holt ls "$clones"
  # A new name every time, so nothing that is there already is touched.
  if probe=$(as_holt mktemp "$clones/.verify-probe.XXXXXX" 2>/dev/null); then
    fail "holt cannot create files in $clones"
    # Not as root: agent owns the folder and chooses what the name leads to.
    as_holt rm -f -- "$probe"
  else
    pass "holt cannot create files in $clones"
  fi

  # The same from inside the sandbox holt.service runs in. Each result is a word
  # the probe prints, so a sandbox that did not start passes nothing.
  # shellcheck disable=SC2016 # $1 and $probe expand inside sh -c, not here
  seen=$(holt_sandbox "$clones" sh -c '
    ls "$1" >/dev/null 2>&1 && echo listed
    if probe=$(mktemp "$1/.verify-probe.XXXXXX" 2>/dev/null); then
      rm -f -- "$probe"
      echo wrote
    else
      echo refused
    fi' _ "$clones" 2>/dev/null || true)
  if grep -qx listed <<<"$seen"; then pass "in the service sandbox holt can list $clones"; else fail "in the service sandbox holt can list $clones"; fi
  if grep -qx refused <<<"$seen"; then
    pass "in the service sandbox holt cannot create files in $clones"
  else
    fail "in the service sandbox holt cannot create files in $clones"
  fi
  # A project that is not cloned: agentctl has to look through the folder as agent.
  answer=$(holt_sandbox "$clones" sudo -n -u agent "$AGENTCTL" workspace-status holt-verify/not-cloned 2>/dev/null || true)
  if [[ $(jq -r '.exists' <<<"$answer" 2>/dev/null) == false ]]; then
    pass "in the service sandbox agentctl works"
  else
    fail "in the service sandbox agentctl works"
  fi
  # An id that exists nowhere: an agentctl from before projects refuses it.
  answer=$(holt_sandbox "$clones" sudo -n -u agent "$AGENTCTL" workspace-status copy-00000000 2>/dev/null || true)
  if [[ $(jq -r '.exists' <<<"$answer" 2>/dev/null) == false ]]; then
    pass "in the service sandbox agentctl reads separate copies"
  else
    fail "in the service sandbox agentctl reads separate copies (run provision.sh again)"
  fi
  check_agent_writes "$clones"

  if ls "$clones" >/dev/null 2>&1; then
    pass "you can list $clones"
  else
    fail "you can list $clones (log out and back in to join group contrib)"
  fi
  mode=$(sudo stat -c '%F %a %U:%G' "$wrapper" 2>/dev/null || true)
  if [[ $mode == "regular file 755 root:root" ]]; then pass "holtgit is 0755 root:root"; else fail "holtgit is 0755 root:root (got ${mode:-missing})"; fi
  directories=$(git -C / config --global --get-all safe.directory 2>/dev/null || true)
  if grep -Fqx -- "$clones/*" <<<"$directories"; then
    pass "your git config trusts the shared clones (safe.directory)"
  else
    fail "your git config trusts the shared clones (safe.directory = $clones/*)"
  fi
  # What git itself decides, since before 2.46 the pattern matches nothing.
  # rev-parse makes the ownership check but, unlike status, runs nothing that
  # the clone's hooks or config name.
  for clone in "$clones"/*/; do
    # Without the slash, so that a symlink is seen as one.
    clone=${clone%/}
    [[ ! -L $clone && -d $clone/.git && ! -L $clone/.git ]] || continue
    # agent chose the name; keep it from steering the terminal.
    shown=${clone//[^A-Za-z0-9._\/-]/?}
    if reason=$(git -C "$clone" rev-parse --git-dir 2>&1); then
      pass "git works for you in $shown"
    elif [[ $reason == *"dubious ownership"* ]]; then
      fail "git rejects the ownership of $shown (git older than 2.46 needs each clone: git config --global --add safe.directory $shown)"
    else
      fail "git cannot open $shown"
    fi
  done
}
# end check_workspaces
check_workspaces

# --- agent sessions (#14) -----------------------------------------------------
# begin check_agent_sessions
# Starts a real session through agentctl, as holt does (from a sandbox like
# holt.service's), and has it report what it can reach: its environment, the
# guard on `gh pr create` and `git push`, the database and the credentials the
# service holds. Only agent writes in the probe folder, and it is always removed.
# The guard hook is run directly, as the session's own script does, since there
# is no agent here to make a tool call: this proves the hook and the settings
# file it comes from, and not that Claude Code calls the hook.
SESSION_PROBE=""
SESSION_NAME=""
SESSION_CLONES=/srv/agent/oss-contrib
remove_session_probe() {
  if [[ -n $SESSION_NAME ]]; then
    holt_sandbox "$SESSION_CLONES" sudo -n -u agent "$AGENTCTL" stop "$SESSION_NAME" >/dev/null 2>&1
    holt_sandbox "$SESSION_CLONES" sudo -n -u agent "$AGENTCTL" delete-transcript "${SESSION_NAME#holt-}" >/dev/null 2>&1
    SESSION_NAME=""
  fi
  [[ -n $SESSION_PROBE ]] || return 0
  # As agent, which made it. Never as root: agent chooses what the name leads to.
  as_agent rm -rf -- "$SESSION_PROBE" >/dev/null 2>&1
  SESSION_PROBE=""
}

# The program the probe session runs. It writes result.txt in its folder.
# shellcheck disable=SC2016 # expands inside the session, not here
SESSION_PROBE_SCRIPT='
hook() { printf "%s" "$1" | bash -c "$HOOK_COMMAND" 2>&1; echo "exit:$?"; }
{
  echo "[env]"
  env | grep -i -e token -e github -e credential -e ntfy -e secret -e notify_socket -e holt_config
  echo "[gh]"
  hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"gh pr create --title x --body y\"}}"
  echo "[push]"
  hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git push\"}}"
  echo "[db]"
  cat /var/lib/holt/holt.db 2>&1 | head -c 200
  echo "[creds]"
  ls -A /run/credentials/holt.service 2>&1 | head -c 200
  echo "[end]"
} >result.txt 2>&1'

# result_section FILE NAME   what the probe printed between [NAME] and the next [..]
result_section() {
  awk -v name="[$2]" '/^\[[a-z]+\]$/ { on = ($0 == name); next } on' <<<"$1"
}

check_agent_sessions() {
  local clones=$SESSION_CLONES hook_command request state waited result section
  hook_command=$(jq -r '.hooks.PreToolUse[0].hooks[0].command // empty' "$MANAGED_SETTINGS" 2>/dev/null)
  SESSION_NAME=holt-$(openssl rand -hex 4)
  # A new name every time, so nothing that is there already is touched.
  SESSION_PROBE=$clones/.verify-session-probe.$$.$RANDOM$RANDOM
  trap remove_session_probe EXIT
  trap 'exit 130' INT TERM
  if [[ -z $hook_command ]] || ! as_agent mkdir -- "$SESSION_PROBE" 2>/dev/null; then
    fail "a probe session could be prepared (guard hook command and a folder in $clones)"
    remove_session_probe
    return
  fi
  request=$(jq -cn --arg script "$SESSION_PROBE_SCRIPT" --arg hook "$hook_command" --arg id "$SESSION_NAME" \
    '{argv: ["/bin/bash", "-c", ("HOOK_COMMAND=" + ($hook | @sh) + "\n" + $script)],
      env: {OSS_HOLT_MODE: "1", HOLT_SESSION_ID: $id}}')
  if printf '%s' "$request" |
    holt_sandbox "$clones" sudo -n -u agent "$AGENTCTL" start "$SESSION_NAME" "$SESSION_PROBE" verify >/dev/null 2>&1; then
    pass "holt can start a session as agent through agentctl"
  else
    fail "holt can start a session as agent through agentctl"
    remove_session_probe
    return
  fi
  state=""
  for ((waited = 0; waited < 30; waited++)); do
    state=$(jq -r '.state' <<<"$(holt_sandbox "$clones" sudo -n -u agent "$AGENTCTL" status "$SESSION_NAME" 2>/dev/null)" 2>/dev/null)
    [[ $state == dead ]] && break
    sleep 1
  done
  result=$(as_agent cat -- "$SESSION_PROBE/result.txt" 2>/dev/null)
  if [[ $state == dead && $result == *"[end]"* ]]; then
    pass "the probe session ran to its end"
  else
    fail "the probe session ran to its end (state ${state:-unknown})"
    remove_session_probe
    return
  fi
  section=$(result_section "$result" env)
  if [[ -z $section ]]; then
    pass "inside a session the environment holds no token or github variable"
  else
    fail "inside a session the environment holds a token or github variable"
  fi
  # The hook's exit status 2 is what makes Claude Code refuse the call, so the
  # message alone is not enough.
  section=$(result_section "$result" gh)
  if grep -q 'Blocked by oss-scout guard' <<<"$section" && grep -qx 'exit:2' <<<"$section"; then
    pass "inside a session the guard hook, run directly, blocks gh pr create (exit 2)"
  else
    fail "inside a session the guard hook, run directly, blocks gh pr create (exit 2)"
  fi
  section=$(result_section "$result" push)
  if grep -q 'Blocked by oss-scout guard' <<<"$section" && grep -qx 'exit:2' <<<"$section"; then
    pass "inside a session the guard hook, run directly, blocks git push (exit 2)"
  else
    fail "inside a session the guard hook, run directly, blocks git push (exit 2)"
  fi
  section=$(result_section "$result" db)
  if grep -qi 'permission denied' <<<"$section"; then
    pass "inside a session the Holt database cannot be read"
  else
    fail "inside a session the Holt database cannot be read"
  fi
  # The service's credentials, which systemd keeps in a folder of holt's alone.
  section=$(result_section "$result" creds)
  if grep -qiE 'permission denied|no such file' <<<"$section" &&
    ! grep -qE 'github-read|github-dispatch|ntfy-token' <<<"$section"; then
    pass "inside a session the credentials of holt.service cannot be read"
  else
    fail "inside a session the credentials of holt.service cannot be read"
  fi
  remove_session_probe
  trap - EXIT INT TERM
}
# end check_agent_sessions
check_agent_sessions

# begin check_session_folders
# The folders between holt and the agent sessions: holt writes the briefings and
# agent only reads them, and the tmux socket is agent's alone (holt reaches it
# only through agentctl). The server itself is a unit of its own.
check_session_folders() {
  local mode
  mode=$(sudo stat -c '%F %a %U:%G' /srv/agent/briefings 2>/dev/null || true)
  if [[ $mode == "directory 2750 holt:agent" ]]; then
    pass "/srv/agent/briefings is 2750 holt:agent"
  else
    fail "/srv/agent/briefings is 2750 holt:agent (got ${mode:-missing})"
  fi
  mode=$(sudo stat -c '%F %a %U:%G' /srv/holt/tmux 2>/dev/null || true)
  if [[ $mode == "directory 700 agent:agent" ]]; then
    pass "/srv/holt/tmux is 700 agent:agent"
  else
    fail "/srv/holt/tmux is 700 agent:agent (got ${mode:-missing})"
  fi
  expect_ok "agent can read /srv/agent/briefings" as_agent_test -r /srv/agent/briefings -a -x /srv/agent/briefings
  expect_ok "agent cannot write in /srv/agent/briefings" as_agent_test ! -w /srv/agent/briefings
  expect_fail "holt cannot enter /srv/holt/tmux" as_holt_test -x /srv/holt/tmux
  expect_fail "holt cannot list /srv/holt/tmux" as_holt ls /srv/holt/tmux
  mode=$(sudo stat -c '%F %a %U:%G' /srv/holt/transcripts 2>/dev/null || true)
  if [[ $mode == "directory 700 agent:agent" ]]; then
    pass "/srv/holt/transcripts is 700 agent:agent"
  else
    fail "/srv/holt/transcripts is 700 agent:agent (got ${mode:-missing})"
  fi
  expect_fail "holt cannot list /srv/holt/transcripts" as_holt ls /srv/holt/transcripts
  expect_ok "agent can write /srv/holt/transcripts" as_agent_test -w /srv/holt/transcripts
  mode=$(sudo stat -c '%F %a %U:%G' /var/lib/holt/archive 2>/dev/null || true)
  if [[ $mode == "directory 700 holt:holt" ]]; then
    pass "/var/lib/holt/archive is 700 holt:holt"
  else
    fail "/var/lib/holt/archive is 700 holt:holt (got ${mode:-missing})"
  fi
  expect_fail "agent cannot read /var/lib/holt/archive" as_agent_test -r /var/lib/holt/archive
  expect_ok "holt-tmux.service is running" systemctl is-active --quiet holt-tmux
  if [[ $(systemctl show -p User --value holt-tmux 2>/dev/null) == agent ]]; then
    pass "holt-tmux.service runs as agent"
  else
    fail "holt-tmux.service runs as agent"
  fi
}
# end check_session_folders
check_session_folders

# begin check_guard_workspace
# End-to-end regression check for the installed guard hook from a real workspace
# directory under /srv/agent/oss-contrib: safe tool calls and briefing reads must
# be allowed, while pushes, Holt config reads, and sessions with cwd under
# /srv/holt or /var/lib/holt must still be blocked (exit 2).
GUARD_PROBE=""
GUARD_CLONES=/srv/agent/oss-contrib
GUARD_BRIEFINGS=/srv/agent/briefings
remove_guard_probe() {
  [[ -n $GUARD_PROBE ]] || return 0
  # As agent, which made it. Never as root: agent chooses what the name leads to.
  as_agent rm -rf -- "$GUARD_PROBE" >/dev/null 2>&1
  GUARD_PROBE=""
}

guard_event_exit() {
  local event=$1 hook_cmd
  hook_cmd=$(jq -r '.hooks.PreToolUse[0].hooks[0].command // empty' "$MANAGED_SETTINGS" 2>/dev/null)
  if [[ -z $hook_cmd ]]; then
    echo 127
    return
  fi
  sudo -n -u agent -i bash -c "$hook_cmd" <<<"$event" >/dev/null 2>&1
  echo $?
}

check_guard_workspace() {
  local briefing_path cmd blocked_cwd event code
  GUARD_PROBE=$GUARD_CLONES/.verify-guard-probe.$$.$RANDOM$RANDOM
  trap remove_guard_probe EXIT
  trap 'exit 130' INT TERM
  if ! as_agent mkdir -- "$GUARD_PROBE" 2>/dev/null; then
    fail "a guard workspace probe folder could be created in $GUARD_CLONES"
    remove_guard_probe
    return
  fi
  briefing_path=$GUARD_BRIEFINGS/example__repo__1/briefing.json

  for cmd in "printenv OSS_HOLT_MODE" "git status" "cat $briefing_path"; do
    event=$(jq -cn --arg cwd "$GUARD_PROBE" --arg c "$cmd" \
      '{tool_name: "Bash", tool_input: {command: $c}, cwd: $cwd}')
    code=$(guard_event_exit "$event")
    if [[ $code == 0 ]]; then
      pass "guard hook allows in workspace: $cmd"
    else
      fail "guard hook allows in workspace: $cmd (exit $code)"
    fi
  done

  event=$(jq -cn --arg cwd "$GUARD_PROBE" --arg p "$briefing_path" \
    '{tool_name: "Read", tool_input: {file_path: $p}, cwd: $cwd}')
  code=$(guard_event_exit "$event")
  if [[ $code == 0 ]]; then
    pass "guard hook allows Read of briefing.json in workspace"
  else
    fail "guard hook allows Read of briefing.json in workspace (exit $code)"
  fi

  event=$(jq -cn --arg cwd "$GUARD_PROBE" --arg c "git push origin main" \
    '{tool_name: "Bash", tool_input: {command: $c}, cwd: $cwd}')
  code=$(guard_event_exit "$event")
  if [[ $code == 2 ]]; then
    pass "guard hook blocks in workspace: git push origin main"
  else
    fail "guard hook blocks in workspace: git push origin main (exit $code)"
  fi

  event=$(jq -cn --arg cwd "$GUARD_PROBE" --arg p "/etc/holt/config.toml" \
    '{tool_name: "Read", tool_input: {file_path: $p}, cwd: $cwd}')
  code=$(guard_event_exit "$event")
  if [[ $code == 2 ]]; then
    pass "guard hook blocks Read of /etc/holt/config.toml in workspace"
  else
    fail "guard hook blocks Read of /etc/holt/config.toml in workspace (exit $code)"
  fi

  for blocked_cwd in /srv/holt /var/lib/holt; do
    event=$(jq -cn --arg cwd "$blocked_cwd" \
      '{tool_name: "Bash", tool_input: {command: "git status"}, cwd: $cwd}')
    code=$(guard_event_exit "$event")
    if [[ $code == 2 ]]; then
      pass "guard hook blocks session with cwd $blocked_cwd"
    else
      fail "guard hook blocks session with cwd $blocked_cwd (exit $code)"
    fi
  done

  remove_guard_probe
  trap - EXIT INT TERM
}
# end check_guard_workspace
check_guard_workspace

# The agent guard must work even in a chat with no contribution environment.
check_general_chat_guard() {
  local tool hook cmd event wanted code
  for tool in claude codex; do
    if [[ $tool == claude ]]; then
      hook=/usr/local/lib/holt/guard/run-guard
    else
      hook=$CODEX_CHAT_DIR/run-guard
    fi
    for cmd in "true" "git push"; do
      wanted=0
      [[ $cmd == "true" ]] || wanted=2
      event=$(jq -cn --arg cwd "$CHAT_SCRATCH" --arg c "$cmd" \
        '{hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {command: $c}, cwd: $cwd}')
      as_agent env -i PATH=/usr/bin:/bin HOME=/home/agent "$hook" <<<"$event" >/dev/null 2>&1
      code=$?
      if [[ $code == "$wanted" ]]; then
        pass "$tool guard returns $wanted without contribution variables: $cmd"
      else
        fail "$tool guard returns $wanted without contribution variables: $cmd (exit $code)"
      fi
    done
  done
}
check_general_chat_guard

# --- holt web socket and sign-in (#6) ----------------------------------------
# begin check_holt_web
HOLT_WEB_SOCKET=/run/holt/web.sock
HOLT_DB=/var/lib/holt/holt.db
check_holt_web() {
  local code curl_exit dns response headers body url pid sockets ss_exit listeners
  local status_json before_id probe_row dedup_row peer_ok self_ips ip reason peer
  if ! sudo test -S "$HOLT_WEB_SOCKET"; then
    fail "holt web socket exists ($HOLT_WEB_SOCKET; is the holt service running?)"
    return
  fi
  if [[ $(as_holt curl -s --max-time 5 --unix-socket "$HOLT_WEB_SOCKET" http://localhost/healthz 2>/dev/null) == '{"ok":true}' ]]; then
    pass "holt can reach its web socket"
  else
    fail "holt can reach its web socket"
  fi
  # The socket is 0600 and owned by holt, so connect(2) fails with EACCES and
  # curl exits 7 ("could not connect") before any HTTP is sent.
  as_agent curl -s -o /dev/null --max-time 5 --unix-socket "$HOLT_WEB_SOCKET" \
    http://localhost/api/status >/dev/null 2>&1
  code=$?
  if [[ $code == 7 ]]; then
    pass "agent cannot connect to the holt web socket (file permissions)"
  else
    fail "agent cannot connect to the holt web socket (curl exit $code, expected 7)"
  fi
  status_json=$(tailscale status --json 2>/dev/null)
  dns=$(jq -r '.Self.DNSName // empty | rtrimstr(".")' <<<"$status_json" 2>/dev/null)
  self_ips=$(jq -r '(.Self.TailscaleIPs // [])[]' <<<"$status_json" 2>/dev/null)
  if [[ -z $dns ]]; then
    fail "the box's own tailnet name is known (tailscale status)"
  else
    # HTTPS on 443 of this box's own name (not plain HTTP, not another port,
    # not another host name) must reach the socket at "/".
    if tailscale serve status --json 2>/dev/null |
      jq -e --arg host "$dns:443" --arg target "unix:$HOLT_WEB_SOCKET" '
        (.TCP["443"].HTTPS == true) and
        (((.Web // {})[$host].Handlers // {})["/"].Proxy == $target)' >/dev/null 2>&1; then
      pass "tailscale serve proxies HTTPS on $dns:443 to unix:$HOLT_WEB_SOCKET"
    else
      fail "tailscale serve proxies HTTPS on $dns:443 to unix:$HOLT_WEB_SOCKET (see deploy/README.md, Holt over Tailscale)"
    fi
    # From the box itself the request arrives from the box's own tailnet
    # address, which holt refuses (own-node rule), whoever is logged in. The 403
    # must be holt's own, not another proxy's: holt's refusal has the
    # X-Content-Type-Options: nosniff header and the body {"error":"forbidden"},
    # and holt must have audited this probe as request.refused with own_node.
    before_id=$(as_holt sqlite3 -readonly "$HOLT_DB" \
      "SELECT COALESCE(MAX(id), 0) FROM audit" 2>/dev/null)
    url="https://$dns/api/status"
    response=$(as_agent curl -s -i --max-time 10 "$url" 2>/dev/null)
    curl_exit=$?
    response=${response//$'\r'/}
    code=$(sed -n '1s#^HTTP/[0-9.]* \([0-9][0-9][0-9]\).*#\1#p' <<<"$response")
    headers=${response%%$'\n\n'*}
    body=${response#*$'\n\n'}
    if ((curl_exit != 0)) || [[ -z $code || $code == 000 ]]; then
      fail "a request from the box to $url got no answer (curl exit $curl_exit; is tailscale serve running?)"
    elif [[ $code != 403 ]]; then
      fail "a request from the box to $url gets 403 from holt (own-node rule) (got $code)"
    elif grep -qiE '^x-content-type-options:[[:space:]]*nosniff[[:space:]]*$' <<<"$headers" &&
      [[ $body == '{"error":"forbidden"}' ]]; then
      pass "a request from the box to $url gets 403 from holt (own-node rule)"
      if [[ ! $before_id =~ ^[0-9]+$ ]]; then
        fail "holt audited the refusal as request.refused with reason own_node (could not read $HOLT_DB before probe)"
      else
        # First check any new request.refused row written for /api/status by
        # this probe. If holt wrote a row with another reason (for example
        # lookup_failed or no_owner), fail immediately even if an older
        # own_node row exists. Only when no new row was written (60s refusal
        # deduplication for the same peer and reason) fall back to the newest
        # row from the last 60s for /api/status from one of this box's own IPs.
        if ! probe_row=$(as_holt sqlite3 -readonly "$HOLT_DB" \
          "SELECT COALESCE(json_extract(detail, '\$.reason'), '') || '|' || COALESCE(peer, '') FROM audit WHERE id > $before_id AND action = 'request.refused' AND json_extract(detail, '\$.route') = '/api/status' ORDER BY id DESC LIMIT 1" 2>/dev/null); then
          fail "holt audited the refusal as request.refused with reason own_node (could not read $HOLT_DB)"
        else
          if [[ -z $probe_row ]]; then
            dedup_row=$(as_holt sqlite3 -readonly "$HOLT_DB" \
              "SELECT COALESCE(json_extract(detail, '\$.reason'), '') || '|' || COALESCE(peer, '') FROM audit WHERE action = 'request.refused' AND json_extract(detail, '\$.route') = '/api/status' AND ts >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-60 seconds') ORDER BY id DESC LIMIT 1" 2>/dev/null)
            probe_row=$dedup_row
          fi
          reason=${probe_row%%|*}
          peer=${probe_row#*|}
          peer_ok=0
          if [[ -n $self_ips && -n $peer ]]; then
            while IFS= read -r ip; do
              if [[ -n $ip && $ip == "$peer" ]]; then
                peer_ok=1
                break
              fi
            done <<<"$self_ips"
          fi
          if [[ $reason == own_node && $peer_ok == 1 ]]; then
            pass "holt audited the refusal as request.refused with reason own_node"
          elif [[ -n $reason ]]; then
            fail "holt audited the refusal as request.refused with reason own_node (got reason=$reason peer=${peer:-none})"
          else
            fail "holt audited the refusal as request.refused with reason own_node (no matching row in $HOLT_DB)"
          fi
        fi
      fi
    else
      fail "a request from the box to $url gets 403, but not from holt (no nosniff header and {\"error\":\"forbidden\"} body)"
    fi
  fi
  pid=$(systemctl show -p MainPID --value holt 2>/dev/null)
  if [[ -z $pid || $pid == 0 ]]; then
    fail "holt is running (MainPID is ${pid:-unknown})"
  else
    # An ss that fails lists nothing, which must not read as "no listeners".
    sockets=$(sudo ss -ltnpH 2>/dev/null)
    ss_exit=$?
    if ((ss_exit != 0)); then
      fail "holt listens on no TCP port (could not list listening sockets: ss exit $ss_exit)"
    else
      listeners=$(grep "pid=$pid," <<<"$sockets")
      if [[ ${HOLT_LOCAL_BROWSER:-off} == on ]]; then
        local bound
        bound=$(awk '{print $4}' <<<"$listeners" | LC_ALL=C sort)
        if [[ $bound == $'127.0.0.1:844\n[::1]:844' ]]; then
          pass "holt listens on IPv4 and IPv6 loopback port 844 only"
        else
          fail "holt must listen on IPv4 and IPv6 loopback port 844 only: $(tr '\n' ' ' <<<"$listeners")"
        fi
      elif [[ -z $listeners ]]; then
        pass "holt listens on no TCP port"
      else
        fail "holt listens on a TCP port: $(tr '\n' ' ' <<<"$listeners")"
      fi
    fi
  fi
}
# end check_holt_web

# begin check_local_browser
check_local_browser() {
  local peer resolve code audited
  if [[ $HOLT_LOCAL_BROWSER != on ]]; then
    if systemctl is-active --quiet holt-local.socket; then
      fail "holt-local.socket is stopped when local browser access is off"
    fi
    return
  fi
  expect_ok "systemd holds holt-local.socket" systemctl is-active --quiet holt-local.socket
  expect_fail "agent cannot read the local browser TLS key" as_agent cat /etc/holt/local-browser/server.key
  for peer in 127.0.0.1 ::1; do
    resolve=$peer
    [[ $peer != ::1 ]] || resolve="[$peer]"
    # Disable proxy and certificate checks so neither can hide a listener that
    # actually answered the agent. Holt refuses the TCP peer before TLS or HTTP.
    as_agent curl -q -ksS --noproxy '*' --max-time 5 --output /dev/null \
      --resolve "holt.internal:844:$resolve" https://holt.internal:844/healthz >/dev/null 2>&1
    code=$?
    if [[ $code != 35 && $code != 56 ]]; then
      fail "Holt closes agent's local browser connection on $peer before TLS (curl exit $code)"
      continue
    fi
    # Only a local_uid audit row can establish that Holt refused the agent;
    # a broken TLS endpoint or a closed port is insufficient. Allow for dedup.
    if audited=$(as_holt sqlite3 -readonly "$HOLT_DB" \
      "SELECT 1 FROM audit WHERE action = 'request.refused' AND peer = '$peer' AND json_extract(detail, '\$.reason') = 'local_uid' AND ts >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-60 seconds') LIMIT 1" 2>/dev/null) &&
      [[ $audited == 1 ]]; then
      pass "Holt refused agent's UID on $peer"
    else
      fail "Holt audited agent's local browser refusal on $peer (no recent local_uid row)"
    fi
  done
}
# end check_local_browser

if ! HOLT_LOCAL_BROWSER=$(sudo /usr/bin/python3 -I - /etc/holt/config.toml <<'EOF'
import sys
import tomllib

with open(sys.argv[1], "rb") as file:
    enabled = tomllib.load(file).get("local_browser", {}).get("enabled", False)
if type(enabled) is not bool:
    sys.exit("local_browser.enabled must be true or false")
print("on" if enabled else "off")
EOF
); then
  fail "can read local_browser.enabled from /etc/holt/config.toml"
fi
check_holt_web
check_local_browser

# --- the agent hook socket and the hook (#18) --------------------------------
# begin check_agent_hooks
# agent.sock is the one door the agent has into Holt: 0660 holt:agent, and it
# serves only POST /internal/agent-event and POST /internal/permission-request, each with the
# session's own token. The web
# socket stays closed to agent (checked in check_holt_web).
HOLT_AGENT_SOCKET=/run/holt/agent.sock
HOLT_HOOK=/usr/local/libexec/holt/holt-hook
HOLT_NO_TOKEN=$(printf 'hst_%064d' 0)
check_agent_hooks() {
  local mode code path event rc
  if ! sudo test -S "$HOLT_AGENT_SOCKET"; then
    fail "holt agent socket exists ($HOLT_AGENT_SOCKET; is the holt service running?)"
    return
  fi
  mode=$(sudo stat -c '%F %a %U:%G' /run/holt 2>/dev/null || true)
  if [[ $mode == "directory 711 holt:holt" ]]; then
    pass "/run/holt is 0711 holt:holt"
  else
    fail "/run/holt is 0711 holt:holt (got ${mode:-missing})"
  fi
  mode=$(sudo stat -c '%F %a %U:%G' "$HOLT_AGENT_SOCKET" 2>/dev/null || true)
  if [[ $mode == "socket 660 holt:agent" ]]; then
    pass "$HOLT_AGENT_SOCKET is 0660 holt:agent"
  else
    fail "$HOLT_AGENT_SOCKET is 0660 holt:agent (got ${mode:-missing})"
  fi
  # agent may traverse /run/holt to reach agent.sock, without being able to list
  # the directory; web.sock is 0600 holt, and agent cannot write in the folder.
  mode=$(sudo stat -c '%F %a %U:%G' "$HOLT_WEB_SOCKET" 2>/dev/null || true)
  if [[ $mode == "socket 600 holt:holt" ]]; then
    pass "$HOLT_WEB_SOCKET is 0600 holt:holt"
  else
    fail "$HOLT_WEB_SOCKET is 0600 holt:holt (got ${mode:-missing})"
  fi
  expect_fail "agent cannot list /run/holt" as_agent ls /run/holt
  expect_fail "agent cannot create files in /run/holt" as_agent touch /run/holt/.verify-probe
  sudo rm -f /run/holt/.verify-probe 2>/dev/null || true
  # The agent socket answers 404 to everything but the event route.
  for path in /api/status /api/sessions /healthz /; do
    code=$(as_agent curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
      --unix-socket "$HOLT_AGENT_SOCKET" "http://localhost$path" 2>/dev/null)
    if [[ $code == 404 ]]; then
      pass "the agent socket answers 404 for $path"
    else
      fail "the agent socket answers 404 for $path (got ${code:-no answer})"
    fi
  done
  code=$(as_agent curl -s -o /dev/null -w '%{http_code}' --max-time 5 --unix-socket "$HOLT_AGENT_SOCKET" \
    -X POST -H 'Content-Type: application/json' -d '{}' http://localhost/internal/agent-event 2>/dev/null)
  if [[ $code == 401 ]]; then
    pass "the agent socket refuses an event with no token (401)"
  else
    fail "the agent socket refuses an event with no token (got ${code:-no answer})"
  fi
  # The hook is root's, and managed settings name it for the events Holt needs.
  mode=$(sudo stat -c '%F %a %U:%G' "$HOLT_HOOK" 2>/dev/null || true)
  if [[ $mode == "regular file 755 root:root" ]]; then
    pass "holt-hook is a regular file, 0755 root:root"
  else
    fail "holt-hook is a regular file, 0755 root:root (got ${mode:-missing})"
  fi
  expect_fail "agent cannot write holt-hook" as_agent_test -w "$HOLT_HOOK"
  for event in Notification PermissionRequest Stop; do
    if jq -e --arg e "$event" --arg c "$HOLT_HOOK $event" \
      '[(.hooks[$e] // [])[].hooks[] | select(.command == $c)] | length == 1' \
      "$MANAGED_SETTINGS" >/dev/null 2>&1; then
      pass "Claude Code managed settings run holt-hook for $event"
    else
      fail "Claude Code managed settings run holt-hook for $event"
    fi
  done
  for event in UserPromptSubmit PostToolUse; do
    if jq -e --arg e "$event" --arg c "$HOLT_HOOK Activity" \
      '[(.hooks[$e] // [])[].hooks[] | select(.command == $c)] | length == 1' \
      "$MANAGED_SETTINGS" >/dev/null 2>&1; then
      pass "Claude Code managed settings run holt-hook Activity for $event"
    else
      fail "Claude Code managed settings run holt-hook Activity for $event"
    fi
  done
  # A hook never holds the agent up: no token, or a token Holt refuses, exits 0.
  rc=0
  as_agent env -u HOLT_SESSION_TOKEN -u HOLT_SESSION_ID "$HOLT_HOOK" Stop </dev/null >/dev/null 2>&1 || rc=$?
  if [[ $rc == 0 ]]; then
    pass "holt-hook exits 0 and sends nothing with no session token"
  else
    fail "holt-hook exits 0 and sends nothing with no session token (exit $rc)"
  fi
  rc=0
  as_agent env HOLT_SESSION_ID=holt-00000000 "HOLT_SESSION_TOKEN=$HOLT_NO_TOKEN" "$HOLT_HOOK" Stop \
    <<<'{}' >/dev/null 2>&1 || rc=$?
  if [[ $rc == 0 ]]; then
    pass "holt-hook exits 0 when Holt refuses its token"
  else
    fail "holt-hook exits 0 when Holt refuses its token (exit $rc)"
  fi
}
# end check_agent_hooks
check_agent_hooks

# --- the owner shell (#17) ---------------------------------------------------
# begin check_owner_shell
# only_member GROUP USER: nobody else is in the group, and it is nobody else's first group.
only_member() {
  local gid members
  IFS=: read -r _ _ gid members < <(getent group "$1") || return 1
  [[ -n $gid && (-z $members || $members == "$2") ]] &&
    ! getent passwd | awk -F: -v gid="$gid" -v user="$2" '$4 == gid && $1 != user { found = 1 } END { exit !found }'
}

# agent can never reach the owner's shell, and holt can run exactly one command
# as the owner: ownerctl attach. The first checks hold whether the shell is on or
# off; those of what is installed are skipped while it is off.
check_owner_shell() {
  local ownerctl=/usr/local/libexec/holt/ownerctl
  local rules_file=/etc/sudoers.d/holt-ownerctl
  local dir=/srv/holt/owner-tmux unit=holt-owner-shell
  local owner home rules out installed=0 kind mode user group
  # The user the installed rule names. With the shell off, you.
  owner=$(sudo sed -n 's/^holt ALL=(\([a-z_][a-z0-9_-]*\)) NOPASSWD:.*/\1/p' "$rules_file" 2>/dev/null | head -n1)
  if sudo test -e "$rules_file"; then installed=1; fi
  [[ -n $owner ]] || owner=$(id -un)
  home=$(getent passwd "$owner" | cut -d: -f6)

  if [[ $(sudo stat -c '%F %a %U:%G' "$ownerctl" 2>/dev/null) == "regular file 755 root:root" ]]; then
    pass "ownerctl is a regular file, 0755 root:root"
  else
    fail "ownerctl is a regular file, 0755 root:root"
  fi
  expect_fail "agent cannot use ownerctl to attach" as_agent "$ownerctl" attach
  # sudo itself must refuse: a failure further on would prove nothing.
  if ! out=$(as_agent env LC_ALL=C sudo -n -u "$owner" "$ownerctl" attach 2>&1) &&
    grep -qE '^(sudo(-rs)?: |Sorry, user )' <<<"$out"; then
    pass "sudo refuses agent ownerctl attach as $owner"
  else
    fail "sudo refuses agent ownerctl attach as $owner"
  fi
  expect_fail "holt cannot run anything else as $owner" as_holt sudo -n -u "$owner" id
  # Ubuntu makes a home folder 0750, for a group of the same name that holds nobody else.
  read -r kind mode user group < <(sudo stat -c '%F %a %U %G' "$home" 2>/dev/null)
  if [[ "$kind $user" == "directory $owner" ]] &&
    { [[ $mode == 700 ]] || { [[ $mode =~ ^7[0-7]0$ ]] && only_member "$group" "$owner"; }; }; then
    pass "nobody but $owner can enter $home"
  else
    fail "nobody but $owner can enter $home (chmod 700 $home)"
  fi
  expect_fail "agent cannot traverse $home" as_agent_test -x "$home"
  if ! out=$(as_agent env LC_ALL=C ls "$home" 2>&1) && grep -q 'Permission denied' <<<"$out"; then
    pass "agent cannot list $home"
  else
    fail "agent cannot list $home"
  fi

  if ((!installed)); then
    printf 'SKIP  the owner shell is off: %s is not installed\n' "$rules_file"
    return
  fi
  if [[ $(sudo stat -c '%a %U:%G' "$rules_file" 2>/dev/null) == "440 root:root" ]]; then
    pass "owner shell sudoers drop-in is 0440 root:root"
  else
    fail "owner shell sudoers drop-in is 0440 root:root"
  fi
  expect_ok "owner shell sudoers drop-in passes visudo" sudo visudo -cqf "$rules_file"
  rules=$(sudo grep -vE '^[[:space:]]*(#|$)' "$rules_file" 2>/dev/null)
  if [[ $owner != root && $owner != holt && $owner != agent &&
    $rules == "holt ALL=($owner) NOPASSWD: $ownerctl attach" ]]; then
    pass "owner shell sudoers drop-in contains only the ownerctl attach rule"
  else
    fail "owner shell sudoers drop-in contains only the ownerctl attach rule"
  fi
  # -l asks sudo whether the command is allowed, and runs nothing.
  expect_ok "holt may run ownerctl attach as $owner" as_holt sudo -n -l -u "$owner" "$ownerctl" attach
  expect_fail "holt may not add an argument to ownerctl attach" \
    as_holt sudo -n -l -u "$owner" "$ownerctl" attach extra
  expect_fail "holt may not run ownerctl with no argument" as_holt sudo -n -l -u "$owner" "$ownerctl"
  if [[ $(sudo stat -c '%F %a %U' "$dir" 2>/dev/null) == "directory 700 $owner" ]]; then
    pass "$dir is 0700 and owned by $owner"
  else
    fail "$dir is 0700 and owned by $owner"
  fi
  expect_ok "$unit.service is running" systemctl is-active --quiet "$unit"
  if [[ $(systemctl show -p User --value "$unit" 2>/dev/null) == "$owner" ]]; then
    pass "$unit.service runs as $owner"
  else
    fail "$unit.service runs as $owner"
  fi
  # Refused by the folder's mode, not because no server is there.
  if ! out=$(as_agent env LC_ALL=C tmux -S "$dir/sock" list-sessions 2>&1) &&
    grep -q 'Permission denied' <<<"$out"; then
    pass "agent cannot reach the owner shell's tmux socket"
  else
    fail "agent cannot reach the owner shell's tmux socket"
  fi
}
# end check_owner_shell
check_owner_shell

# begin check_publish
# Publish (#23): holt may run exactly `ownerctl publish` as the owner, whether or
# not the owner shell is on. agent can neither use it nor read the owner's gh
# login, which is kept outside /home (holt.service hides /home).
check_publish() {
  local ownerctl=/usr/local/libexec/holt/ownerctl
  local rules_file=/etc/sudoers.d/holt-ownerctl-publish
  local gh_dir=/srv/holt/owner-gh scout=/opt/oss-scout
  local owner rules out
  owner=$(sudo sed -n 's/^holt ALL=(\([a-z_][a-z0-9_-]*\)) NOPASSWD:.*/\1/p' "$rules_file" 2>/dev/null | head -n1)

  if scout_off && ! sudo test -e "$scout"; then
    printf 'SKIP  %s is not there: Scout is not set up\n' "$scout"
  else
    if [[ $(sudo stat -c '%F %a %U:%G' "$scout" 2>/dev/null) == "directory 755 root:root" ]]; then
      pass "$scout is 0755 root:root"
    else
      fail "$scout is 0755 root:root"
    fi
    expect_fail "holt cannot write to $scout" as_holt_test -w "$scout"
    expect_fail "agent cannot write to $scout" as_agent_test -w "$scout"
    expect_ok "the oss-scout update timer is enabled" systemctl is-enabled --quiet holt-oss-scout-update.timer
  fi
  if ! sudo test -e "$rules_file"; then
    printf 'SKIP  no owner user is configured: %s is not installed\n' "$rules_file"
    return
  fi
  if [[ $(sudo stat -c '%a %U:%G' "$rules_file" 2>/dev/null) == "440 root:root" ]]; then
    pass "publish sudoers drop-in is 0440 root:root"
  else
    fail "publish sudoers drop-in is 0440 root:root"
  fi
  expect_ok "publish sudoers drop-in passes visudo" sudo visudo -cqf "$rules_file"
  rules=$(sudo grep -vE '^[[:space:]]*(#|$)' "$rules_file" 2>/dev/null)
  if [[ -n $owner && $owner != root && $owner != holt && $owner != agent &&
    $rules == "holt ALL=($owner) NOPASSWD: $ownerctl publish" ]]; then
    pass "publish sudoers drop-in contains only the ownerctl publish rule"
  else
    fail "publish sudoers drop-in contains only the ownerctl publish rule"
  fi
  [[ -n $owner ]] || return
  expect_ok "holt may run ownerctl publish as $owner" as_holt sudo -n -l -u "$owner" "$ownerctl" publish
  expect_fail "holt may not add an argument to ownerctl publish" \
    as_holt sudo -n -l -u "$owner" "$ownerctl" publish extra
  expect_fail "agent cannot use ownerctl to publish" as_agent "$ownerctl" publish
  # sudo itself must refuse: a failure further on would prove nothing.
  if ! out=$(as_agent env LC_ALL=C sudo -n -u "$owner" "$ownerctl" publish 2>&1 </dev/null) &&
    grep -qE '^(sudo(-rs)?: |Sorry, user )' <<<"$out"; then
    pass "sudo refuses agent ownerctl publish as $owner"
  else
    fail "sudo refuses agent ownerctl publish as $owner"
  fi
  if [[ $(sudo stat -c '%F %a %U' "$gh_dir" 2>/dev/null) == "directory 700 $owner" ]]; then
    pass "$gh_dir is 0700 and owned by $owner"
  else
    fail "$gh_dir is 0700 and owned by $owner"
  fi
  expect_fail "agent cannot list $gh_dir" as_agent ls "$gh_dir"
  expect_fail "agent cannot read the owner's gh login" as_agent cat "$gh_dir/hosts.yml"
  expect_fail "holt cannot list $gh_dir" as_holt ls "$gh_dir"
  expect_fail "holt cannot read the owner's gh login" as_holt cat "$gh_dir/hosts.yml"
}
# end check_publish
check_publish

# begin check_agent_skills
# The /contribute skill is linked from the read-only oss-scout checkout into
# agent's personal skills directory so sessions started under /srv/agent/oss-contrib
# can load it without being able to edit it.
check_agent_skills() {
  local link=/home/agent/.claude/skills/contribute
  local expected=/opt/oss-scout/.claude/skills/contribute
  local mode target
  if scout_off && ! sudo test -e /opt/oss-scout; then
    printf 'SKIP  %s: Scout is not set up\n' "$link"
    return
  fi
  mode=$(sudo stat -c '%F %U:%G' "$link" 2>/dev/null || true)
  if [[ $mode == "symbolic link root:root" ]]; then
    pass "$link is a root-owned symlink"
  else
    fail "$link is a root-owned symlink (got ${mode:-missing})"
  fi
  target=$(sudo readlink "$link" 2>/dev/null || true)
  if [[ $target == "$expected" ]]; then
    pass "$link points to $expected"
  else
    fail "$link points to $expected (got ${target:-missing})"
  fi
  expect_ok "agent can read $link/SKILL.md" as_agent_test -r "$link/SKILL.md"
  expect_fail "agent cannot write $link/SKILL.md" as_agent_test -w "$link/SKILL.md"
  expect_fail "agent cannot write in $link" as_agent_test -w "$link"
}
# end check_agent_skills
check_agent_skills

echo
if ((FAILED)); then
  echo "Some checks FAILED."
  exit 1
fi
echo "All checks passed."
