param(
  [Parameter(Mandatory)][string]$Zip,
  [string]$Target=(Join-Path $env:USERPROFILE 'Apps\WhatsAppAuto')
)
# Installs a release ZIP into $Target, restarts the app and rolls back if it does not become ready.
# Private data stays in %LOCALAPPDATA%\WhatsAppAuto and is never touched here.
$ErrorActionPreference='Stop'
$Zip=[IO.Path]::GetFullPath($Zip)
$Target=[IO.Path]::GetFullPath($Target).TrimEnd('\')
$previous="$Target.previous"
$incoming="$Target.incoming"

$expected=(Get-Content -LiteralPath "$Zip.sha256" -Raw).Split(' ')[0].Trim()
if ((Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) { throw 'Release ZIP checksum mismatch.' }
# Only ever replace folders that a release created.
foreach ($folder in @($Target,$previous,$incoming)) {
  if ((Test-Path -LiteralPath $folder) -and -not (Test-Path -LiteralPath (Join-Path $folder 'MANIFEST.json'))) { throw "Not a release folder, refusing to replace it: $folder" }
}

if (Test-Path -LiteralPath $incoming) { Remove-Item -LiteralPath $incoming -Recurse -Force }
$unpack="$Target.unpack-$([Guid]::NewGuid().ToString('N'))"
Expand-Archive -LiteralPath $Zip -DestinationPath $unpack
$stage=@(Get-ChildItem -LiteralPath $unpack -Directory)
if ($stage.Count -ne 1) { throw "Unexpected ZIP layout in $unpack" }
Move-Item -LiteralPath $stage[0].FullName -Destination $incoming
Remove-Item -LiteralPath $unpack -Recurse -Force

function Invoke-Manage([string]$Action) { & (Join-Path $Target 'scripts\manage.ps1') -Action $Action -NoBrowser }

if (Test-Path -LiteralPath $Target) {
  Invoke-Manage Stop
  if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
  Move-Item -LiteralPath $Target -Destination $previous
}
Move-Item -LiteralPath $incoming -Destination $Target

try { Invoke-Manage Start }
catch {
  $failure=$_
  if (Test-Path -LiteralPath $previous) {
    Invoke-Manage Stop
    Move-Item -LiteralPath $Target -Destination $incoming
    Move-Item -LiteralPath $previous -Destination $Target
    Invoke-Manage Start
    Write-Output 'Rolled back to the previous version.'
  }
  throw $failure
}
Write-Output "Deployed to $Target"
