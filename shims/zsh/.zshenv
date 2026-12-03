# DevilShell 用 ZDOTDIR 讓 zsh 先讀這個檔。這裡立刻還原，接著照常讀使用者自己的設定。
if [[ -n "$DEVILSHELL_ZDOTDIR" ]]; then
  export ZDOTDIR="$DEVILSHELL_ZDOTDIR"
else
  unset ZDOTDIR
fi
unset DEVILSHELL_ZDOTDIR
[[ -r "${ZDOTDIR:-$HOME}/.zshenv" ]] && source "${ZDOTDIR:-$HOME}/.zshenv"

# 使用者的設定都讀完、第一次顯示提示字元前，才定義 codex（使用者自己定義過就不動）
if [[ -o interactive && -n "$DEVILSHELL_SHIMS" ]]; then
  _devilshell_setup() {
    precmd_functions=(${precmd_functions:#_devilshell_setup})
    unfunction _devilshell_setup
    zmodload -e zsh/parameter || zmodload zsh/parameter 2>/dev/null || return 0
    (( $+functions[codex] )) || functions[codex]='"$DEVILSHELL_SHIMS/codex" "$@"'
  }
  typeset -ga precmd_functions
  precmd_functions+=(_devilshell_setup)
fi
