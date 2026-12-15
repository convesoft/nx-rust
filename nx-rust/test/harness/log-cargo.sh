#!/bin/sh
# POSIX sh cargo wrapper template instantiated by cargo-wrapper.ts.
# Fast path: logs plain ASCII calls <= 512 bytes (POSIX PIPE_BUF atomic O_APPEND)
# directly and execs @CARGO@ with @CARGO_FOLDER@ first on PATH (no Node startup).
# Falls back to @NODE@ @SCRIPT@ (log-cargo.cjs) when NX_RUST_TEST_CARGO_VERSION /
# NX_RUST_TEST_HOLD_CARGO are set, nx_rust_* vars exist, PWD has symlinks, PATH lacks
# our dir, non-ASCII/backslash chars appear, or the JSON line is >= 512 bytes.

case ${nx_rust_plain+x}${nx_rust_safe+x}${nx_rust_folder+x}${nx_rust_line+x}${nx_rust_comma+x}${nx_rust_arg+x}${nx_rust_rest+x}${nx_rust_part+x} in
?*) exec @NODE@ @SCRIPT@ @CARGO@ @LOG@ "$@" ;;
esac

nx_rust_plain=yes
if [ -n "${NX_RUST_TEST_CARGO_VERSION-}${NX_RUST_TEST_HOLD_CARGO-}" ]; then
  nx_rust_plain=
fi

case $0 in
/*) ;;
*) nx_rust_plain= ;;
esac
case :${PATH-}: in
*:"${0%/*}":*) ;;
*) nx_rust_plain= ;;
esac

# Every printable ASCII character but `"` and `\`, listed one by one because
# a range depends on the locale, with `]` first and `-` last in each bracket
# expression so both stand for themselves. Arguments may also hold `"`, which
# the loop below escapes.
nx_rust_safe=']abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 !#$%&'\''()*+,./:;<=>?@[^_`{|}~'
case "${PWD-}/${RUSTUP_AUTO_INSTALL-}" in
*[!$nx_rust_safe-]*) nx_rust_plain= ;;
esac
case "$*" in
*[!$nx_rust_safe\"-]*) nx_rust_plain= ;;
esac

case ${PWD-} in
/) ;;
*/ | *//* | */./* | */. | */../* | */..) nx_rust_plain= ;;
/*)
  nx_rust_folder=$PWD
  while [ -n "$nx_rust_plain" ] && [ -n "$nx_rust_folder" ]; do
    if [ -h "$nx_rust_folder" ]; then
      nx_rust_plain=
    fi
    nx_rust_folder=${nx_rust_folder%/*}
  done
  ;;
*) nx_rust_plain= ;;
esac

if [ -n "$nx_rust_plain" ]; then
  if [ "$PWD" -ef . ] && [ -r . ]; then
    :
  else
    nx_rust_plain=
  fi
fi

if [ -n "$nx_rust_plain" ]; then
  nx_rust_line="{\"cwd\":\"$PWD\",\"args\":["
  nx_rust_comma=
  for nx_rust_arg in "$@"; do
    case $nx_rust_arg in
    *\"*)
      nx_rust_rest=$nx_rust_arg
      nx_rust_arg=
      while :; do
        case $nx_rust_rest in
        *\"*)
          nx_rust_part=${nx_rust_rest%%\"*}
          nx_rust_arg="$nx_rust_arg$nx_rust_part\\\""
          nx_rust_rest=${nx_rust_rest#*\"}
          ;;
        *)
          nx_rust_arg="$nx_rust_arg$nx_rust_rest"
          break
          ;;
        esac
      done
      ;;
    esac
    nx_rust_line="$nx_rust_line$nx_rust_comma\"$nx_rust_arg\""
    nx_rust_comma=,
  done
  if [ -n "${RUSTUP_AUTO_INSTALL+set}" ]; then
    nx_rust_line="$nx_rust_line],\"env\":{\"RUSTUP_AUTO_INSTALL\":\"$RUSTUP_AUTO_INSTALL\"}}"
  else
    nx_rust_line="$nx_rust_line],\"env\":{\"RUSTUP_AUTO_INSTALL\":null}}"
  fi
  if [ "${#nx_rust_line}" -ge 512 ]; then
    nx_rust_plain=
  fi
fi

if [ -n "$nx_rust_plain" ]; then
  printf '%s\n' "$nx_rust_line" >>@LOG@ || exit 1
  unset nx_rust_plain nx_rust_safe nx_rust_folder nx_rust_line nx_rust_comma nx_rust_arg nx_rust_rest nx_rust_part
  PATH=@CARGO_FOLDER@:$PATH
  export PATH
  exec @CARGO@ "$@"
fi

unset nx_rust_plain nx_rust_safe nx_rust_folder nx_rust_line nx_rust_comma nx_rust_arg nx_rust_rest nx_rust_part
exec @NODE@ @SCRIPT@ @CARGO@ @LOG@ "$@"
