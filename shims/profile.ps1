# DevilShell terminals only: start interactive codex with --no-daemon (see shims/codex for why).
# ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less files as ANSI.
function global:codex {
  $real = Get-Command codex -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $real) { Write-Error 'codex: command not found'; $global:LASTEXITCODE = 127; return }
  $path = $real.Path
  $valued = '-c', '--config', '--enable', '--disable', '-i', '--image', '-m', '--model', '--local-provider', '-p', '--profile', '-s', '--sandbox', '-a', '--ask-for-approval', '-C', '--cd', '--add-dir'
  $other = 'agents', 'exec', 'e', 'review', 'login', 'logout', 'mcp', 'mcp-server', 'plugin', 'app-server', 'remote-control', 'app', 'completion', 'update', 'doctor', 'sandbox', 'debug', 'apply', 'a', 'queue', 'archive', 'unarchive', 'delete', 'migrate-rollouts', 'migrate-nfs-db', 'cloud', 'exec-server', 'features', 'help'
  $add = $true; $first = $null; $skip = $false
  foreach ($a in $args) {
    $t = [string]$a
    if ($t -in '--no-daemon', '--remote', '-h', '--help', '-V', '--version' -or $t -like '--remote=*') { $add = $false; break }
    if ($skip) { $skip = $false; continue }
    if ($null -eq $first) {
      if ($t -eq '--') { $first = $t } elseif ($valued -ccontains $t) { $skip = $true } elseif ($t -notlike '-*') { $first = $t }
    }
  }
  if ($first -and $other -ccontains $first) { $add = $false }
  if ($add -and -not $MyInvocation.ExpectingInput -and ((& $path --help 2>$null | Out-String) -like '*--no-daemon*')) {
    & $path --no-daemon @args
  } elseif ($MyInvocation.ExpectingInput) {
    $input | & $path @args
  } else {
    & $path @args
  }
}
