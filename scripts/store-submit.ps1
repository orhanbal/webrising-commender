# Submits one WECOMMANDER Store package (MSIX) to Partner Center through the
# Microsoft Store submission API, and commits the submission for certification.
#
# Used by .github/workflows/store-submission.yml after a production release.
# Needs a Microsoft Entra application added to Partner Center (Account
# settings -> User management -> Microsoft Entra applications) with the
# Manager role; see docs/MICROSOFT_STORE_SUBMISSION.md.
#
#   STORE_TENANT_ID, STORE_CLIENT_ID, STORE_CLIENT_SECRET  (environment)
#   -AppId   the Store ID (9P66C88PSBP6)
#   -Msix    path to WECOMMANDER-Store-x64.msix
#   -Version the package version inside it (1.0.<build>.0)
#
# It never deletes a pending submission: while one is pending (in
# certification, or started by hand) it sends nothing and says so. A version that is not newer than every package already in
# the Store is skipped (a rollback, or a release that was submitted before).

param(
  [Parameter(Mandatory = $true)][string]$AppId,
  [Parameter(Mandatory = $true)][string]$Msix,
  [Parameter(Mandatory = $true)][string]$Version
)

$ErrorActionPreference = 'Stop'
$api = 'https://manage.devcenter.microsoft.com/v1.0/my'

foreach ($name in 'STORE_TENANT_ID', 'STORE_CLIENT_ID', 'STORE_CLIENT_SECRET') {
  if (-not [Environment]::GetEnvironmentVariable($name)) { throw "$name is not set" }
}
if (-not (Test-Path $Msix)) { throw "package not found: $Msix" }

$token = (Invoke-RestMethod -Method Post `
    -Uri "https://login.microsoftonline.com/$($env:STORE_TENANT_ID)/oauth2/token" `
    -ContentType 'application/x-www-form-urlencoded' `
    -Body @{
      grant_type    = 'client_credentials'
      client_id     = $env:STORE_CLIENT_ID
      client_secret = $env:STORE_CLIENT_SECRET
      resource      = 'https://manage.devcenter.microsoft.com'
    }).access_token
$headers = @{ Authorization = "Bearer $token" }

function Call([string]$method, [string]$path, $body = $null) {
  $request = @{ Method = $method; Uri = "$api/$path"; Headers = $headers; ContentType = 'application/json' }
  if ($null -ne $body) { $request.Body = ($body | ConvertTo-Json -Depth 20) }
  Invoke-RestMethod @request
}

$app = Call GET "applications/$AppId"
if ($app.pendingApplicationSubmission) {
  # Usually the previous release still in certification; the next run sends
  # this one once it is done. One started by hand in Partner Center is left alone.
  Write-Host "::notice::A submission ($($app.pendingApplicationSubmission.id)) is still pending in Partner Center; nothing sent now. A later run sends $Version once it is finished."
  exit 0
}

# Skip a version that is not newer than what the Store already has.
$wanted = [version]$Version
if ($app.lastPublishedApplicationSubmission) {
  $published = Call GET "applications/$AppId/submissions/$($app.lastPublishedApplicationSubmission.id)"
  $newest = $published.applicationPackages | ForEach-Object { [version]$_.version } | Sort-Object -Descending | Select-Object -First 1
  if ($newest -and $wanted -le $newest) {
    Write-Host "::notice::Store already has $newest; $Version is not newer, nothing to submit."
    exit 0
  }
}

$submission = Call POST "applications/$AppId/submissions"
Write-Host "Created submission $($submission.id)"

# The new package replaces the earlier ones (one MSIX, x64).
$packages = @($submission.applicationPackages | Where-Object { $_ })
foreach ($package in $packages) { $package.fileStatus = 'PendingDelete' }
$fileName = "WECOMMANDER-$Version-x64.msix"
$packages += [pscustomobject]@{
  fileName                  = $fileName
  fileStatus                = 'PendingUpload'
  minimumDirectXVersion     = 'None'
  minimumSystemRam          = 'None'
}
$submission.applicationPackages = $packages
$updated = Call PUT "applications/$AppId/submissions/$($submission.id)" $submission

# The package goes up as a zip to the submission's blob.
$work = Join-Path ([IO.Path]::GetTempPath()) ("store-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
Copy-Item $Msix (Join-Path $work $fileName)
$zip = Join-Path ([IO.Path]::GetTempPath()) ("store-" + [guid]::NewGuid() + '.zip')
Compress-Archive -Path (Join-Path $work $fileName) -DestinationPath $zip
Invoke-RestMethod -Method Put -Uri $updated.fileUploadUrl -InFile $zip `
  -Headers @{ 'x-ms-blob-type' = 'BlockBlob' } -ContentType 'application/octet-stream' | Out-Null
Write-Host "Uploaded $fileName"

Call POST "applications/$AppId/submissions/$($submission.id)/commit" | Out-Null
Write-Host "Committed; waiting for Partner Center to accept it"

$deadline = (Get-Date).AddMinutes(30)
do {
  Start-Sleep -Seconds 30
  $status = Call GET "applications/$AppId/submissions/$($submission.id)/status"
  Write-Host "status: $($status.status)"
} while ($status.status -eq 'CommitStarted' -and (Get-Date) -lt $deadline)

if ($status.status -eq 'CommitFailed') {
  $details = $status.statusDetails | ConvertTo-Json -Depth 10
  throw "Partner Center refused the submission: $details"
}
Write-Host "::notice::Submitted $Version to the Microsoft Store (submission $($submission.id), status $($status.status)). Certification usually takes from a few hours to a few days."
