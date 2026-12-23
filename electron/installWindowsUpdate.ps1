$ErrorActionPreference = 'Stop'
$jobDir = (Get-Location).ProviderPath
$job = Get-Content -LiteralPath (Join-Path $jobDir 'job.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$target = Split-Path -LiteralPath $job.executable
$stage = Join-Path $jobDir 'stage'
$backup = Join-Path $jobDir 'backup'
$files = [Collections.Generic.List[object]]::new()
$changed = [Collections.Generic.List[object]]::new()
$createdDirs = [Collections.Generic.List[string]]::new()
$closed = $false
$updateLock = $null

function Ensure-UpdateDirectory([string] $directory) {
  if ([IO.Directory]::Exists($directory)) { return }
  Ensure-UpdateDirectory ([IO.Path]::GetDirectoryName($directory))
  [void][IO.Directory]::CreateDirectory($directory)
  $createdDirs.Add($directory)
}

try {
  $presenter = Get-Process -Id $job.pid
  $hasher = [Security.Cryptography.SHA256]::Create()
  try {
    $lockId = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($target.ToUpperInvariant()))).Replace('-', '')
  } finally { $hasher.Dispose() }
  # Two copies can share a portable folder. Only one may replace its files.
  $lockFile = Join-Path ([IO.Path]::GetTempPath()) "interact-update-$lockId.lock"
  $updateLock = [IO.FileStream]::new($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($job.archive)
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  try {
    foreach ($entry in $zip.Entries) {
      $relative = $entry.FullName.Replace('\', '/').TrimEnd('/')
      $parts = $relative.Split('/')
      foreach ($part in $parts) {
        if (!$part -or $part -match '[<>:"|?*\x00-\x1f]|[. ]$|^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(\.|$)') {
          throw 'The update archive contains an invalid Windows path.'
        }
      }
      # A portable project can live next to the executable for its entire life.
      if ($parts -contains '.env' -or $parts -contains 'InterAct.config.json' -or $parts -contains 'key.txt' -or !$entry.Name) { continue }
      if (!$seen.Add($relative)) { throw 'The update archive contains duplicate files.' }
      $stagedFile = Join-Path $stage $relative
      $installFile = $target
      foreach ($part in $parts) {
        $installFile = Join-Path $installFile $part
        $existing = Get-Item -LiteralPath $installFile -Force -ErrorAction SilentlyContinue
        if ($existing -and ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
          throw 'An update path points to a Windows shortcut or junction.'
        }
      }
      if ([IO.Directory]::Exists($installFile)) { throw 'An update file would replace a folder.' }
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($stagedFile))
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $stagedFile)
      $files.Add(@{ source = $stagedFile; destination = $installFile; backup = (Join-Path $backup $relative); existed = [IO.File]::Exists($installFile) })
    }
  } finally {
    $zip.Dispose()
  }
  if (!$seen.Contains([IO.Path]::GetFileName($job.executable)) -or !$seen.Contains('resources/app.asar')) {
    throw 'The update archive does not match this InterAct installation.'
  }
  $writeCheck = Join-Path $target ('.interact-update-' + [Guid]::NewGuid().ToString('N'))
  $handle = [IO.File]::Open($writeCheck, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  $handle.Dispose()
  [IO.File]::Delete($writeCheck)

  # Tell the app to quit only after the download is unpacked and checked.
  [IO.File]::WriteAllText((Join-Path $jobDir 'ready'), '')
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  while (!$presenter.HasExited) {
    if ((Test-Path -LiteralPath (Join-Path $jobDir 'cancel')) -or [DateTime]::UtcNow -ge $deadline) { exit 1 }
    Start-Sleep -Milliseconds 250
  }
  if (!(Test-Path -LiteralPath (Join-Path $jobDir 'install')) -or (Test-Path -LiteralPath (Join-Path $jobDir 'cancel'))) { exit 1 }
  $closed = $true

  foreach ($file in $files) {
    if ($file.existed) {
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file.backup))
      [IO.File]::Copy($file.destination, $file.backup)
    }
  }
  foreach ($file in $files) {
    Ensure-UpdateDirectory ([IO.Path]::GetDirectoryName($file.destination))
    $changed.Add($file)
    [IO.File]::Copy($file.source, $file.destination, $true)
  }
  Start-Process -FilePath $job.executable -WorkingDirectory $target
} catch {
  $message = $_.Exception.Message
  $rollbackFailed = $false
  if ($closed) {
    for ($index = $changed.Count - 1; $index -ge 0; $index--) {
      $file = $changed[$index]
      try {
        if ($file.existed) { [IO.File]::Copy($file.backup, $file.destination, $true) }
        else { [IO.File]::Delete($file.destination) }
      } catch { $rollbackFailed = $true }
    }
    for ($index = $createdDirs.Count - 1; $index -ge 0; $index--) {
      try { [IO.Directory]::Delete($createdDirs[$index]) } catch { }
    }
  }
  [IO.File]::WriteAllText((Join-Path $jobDir 'error.txt'), $message)
  if ($closed) {
    Add-Type -AssemblyName System.Windows.Forms
    if ($rollbackFailed) {
      $message += "`n`nThe previous files are backed up at $backup."
    } else {
      Start-Process -FilePath $job.executable -WorkingDirectory $target -ErrorAction SilentlyContinue
    }
    [void][Windows.Forms.MessageBox]::Show($message, 'InterAct')
  }
  exit 1
} finally {
  if ($updateLock) { $updateLock.Dispose() }
}

# The helper runs in the temporary directory made for this single update.
$systemTemp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
if ((Split-Path -LiteralPath $jobDir).Equals($systemTemp, [StringComparison]::OrdinalIgnoreCase) -and
    (Split-Path -Path $jobDir -Leaf) -match '^interact-update-[a-zA-Z0-9]+$') {
  Set-Location -LiteralPath $systemTemp
  Remove-Item -LiteralPath $jobDir -Recurse -Force -ErrorAction SilentlyContinue
}
