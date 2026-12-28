#!/bin/bash
set +x
set -euo pipefail

PATH=/usr/bin:/bin
chrome=$(command -v google-chrome || command -v google-chrome-stable)

pdf=
debug_pipe=0
for arg in "$@"; do
  case $arg in
    --print-to-pdf | --print-to-pdf=) exit 1 ;;
    --print-to-pdf=*) pdf=${arg#*=} ;;
    --remote-debugging-pipe) debug_pipe=1 ;;
  esac
done

if [[ -n $pdf ]]; then
  render_dir=${pdf%/*}
  # ينظّف الخادم هذا المجلد الفريد بعد الطباعة، بما فيه ملف تعريف Chrome.
  [[ $debug_pipe == 0 && $pdf == "${TMPDIR:?}"/server-pdf-*/output.pdf &&
    ${!#} == "$render_dir/input.html" ]]
  exec env -i PATH="$PATH" HOME="$render_dir" TMPDIR="$TMPDIR" LANG=C.UTF-8 "$chrome" \
    "--user-data-dir=$render_dir/chrome-profile" \
    --proxy-server=http://127.0.0.1:18082 '--proxy-bypass-list=<-loopback>' \
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1' \
    --disable-background-networking --disable-quic \
    --force-webrtc-ip-handling-policy=disable_non_proxied_udp "$@"
fi

# تبقى قواعد الوكيل والسياق الخاصة بكل رحلة Playwright كما هي.
if (( debug_pipe )) || [[ $# == 1 && $1 == --version ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-$HOME}" LANG=C.UTF-8 "$chrome" "$@"
fi
exit 1
