#!/usr/bin/env bash
# Installs what a laptop needs for the letter editor. Ubuntu and macOS.
#
#   editor/setup.sh            Node, to run the editor from this folder (node editor/serve.js)
#   editor/setup.sh --test     also ffmpeg, Firefox and its driver, to run editor/test/
#   editor/setup.sh --check    only report what is missing; install nothing
#
# Safe to run again: anything already installed is left alone. On Ubuntu it asks for your
# password (sudo) when something has to be installed; on macOS it uses Homebrew.

set -euo pipefail

NODE_MIN=18
want_test=0
check_only=0
for arg in "$@"; do
  case "$arg" in
    --test) want_test=1 ;;
    --check) check_only=1 ;;
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

have() { command -v "$1" >/dev/null 2>&1; }
node_ok() { have node && [ "$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)" -ge "$NODE_MIN" ]; }
firefox_ok() { have firefox || [ -d /Applications/Firefox.app ]; }

missing=""
note() { missing="$missing $1"; echo "  missing: $2"; }
report() {
  missing=""
  node_ok || note node "Node $NODE_MIN or newer$(have node && echo " (found $(node --version))")"
  have git || note git "git"
  if [ "$want_test" = 1 ]; then
    have ffmpeg && have ffprobe || note ffmpeg "ffmpeg"
    firefox_ok || note firefox "Firefox"
    have geckodriver || note geckodriver "geckodriver (lets the tests drive Firefox)"
  fi
}

install_ubuntu() {
  have apt-get || { echo "This script knows Ubuntu (apt) and macOS. Install by hand:$missing" >&2; exit 1; }
  packages=""
  snaps=""
  for item in $missing; do
    case "$item" in
      node)
        # Ubuntu 24.04 and later carry a new enough Node; older releases get it as a snap.
        candidate=$(apt-cache policy nodejs 2>/dev/null | sed -n 's/^ *Candidate: *\([0-9]*\).*/\1/p')
        if [ "${candidate:-0}" -ge "$NODE_MIN" ]; then packages="$packages nodejs"; else snaps="$snaps node"; fi ;;
      git) packages="$packages git" ;;
      ffmpeg) packages="$packages ffmpeg" ;;
      firefox|geckodriver) case " $snaps " in *" firefox "*) ;; *) snaps="$snaps firefox" ;; esac ;;   # the snap brings geckodriver
    esac
  done
  if [ -n "$packages" ]; then
    echo "Installing with apt:$packages"
    sudo apt-get update
    # shellcheck disable=SC2086
    sudo apt-get install -y $packages
  fi
  for snap in $snaps; do
    echo "Installing the $snap snap"
    if [ "$snap" = node ]; then sudo snap install node --classic; else sudo snap install "$snap"; fi
  done
}

install_mac() {
  if ! have brew; then
    echo "Homebrew is needed to install these on a Mac. Get it from https://brew.sh, then run this again." >&2
    exit 1
  fi
  for item in $missing; do
    case "$item" in
      node|git|ffmpeg|geckodriver) echo "Installing $item with Homebrew"; brew install "$item" ;;
      firefox) echo "Installing Firefox with Homebrew"; brew install --cask firefox ;;
    esac
  done
}

echo "Checking what the letter editor needs$([ "$want_test" = 1 ] && echo ", tests included")…"
report
if [ -z "$missing" ]; then
  echo "  everything is here: Node $(node --version)$([ "$want_test" = 1 ] && echo ", ffmpeg, Firefox, geckodriver")"
elif [ "$check_only" = 1 ]; then
  echo "Nothing was installed (--check). Run without --check to install."
  exit 1
else
  case "$(uname -s)" in
    Linux) install_ubuntu ;;
    Darwin) install_mac ;;
    *) echo "This script knows Ubuntu and macOS only. Install by hand:$missing" >&2; exit 1 ;;
  esac
  hash -r
  echo "Checking again…"
  report
  if [ -n "$missing" ]; then
    echo "Still missing:$missing. Open a new terminal and run this again; if it persists, install them by hand." >&2
    exit 1
  fi
  echo "  everything is here: Node $(node --version)"
fi

cat <<'EOF'

To write a letter:   node editor/serve.js        then open http://localhost:8026/editor/
EOF
if [ "$want_test" = 1 ]; then
  cat <<'EOF'
To test the editor:  node editor/test/browser.test.mjs        (Firefox; add --browser chromium for Chromium)
                     node editor/test/gif.test.mjs
EOF
fi
