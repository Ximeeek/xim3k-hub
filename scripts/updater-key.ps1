param(
    [ValidateSet('initialize', 'build', 'github-secret')]
    [string]$Mode = 'build',
    [string[]]$BuildArguments = @()
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$publisherRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'xim3k-hub-publisher'
$encryptedPath = Join-Path $publisherRoot 'updater-private.dpapi'
$publicPath = Join-Path $publisherRoot 'updater-public.pub'
$entropy = [Text.Encoding]::UTF8.GetBytes('xim3k-hub-updater-v1')

if ($Mode -eq 'initialize') {
    if (Test-Path -LiteralPath $encryptedPath) {
        if (!(Test-Path -LiteralPath $publicPath)) { throw 'Signing key exists but its public companion is missing. Restore the original pair; do not rotate it.' }
        Write-Output 'Existing signing identity retained.'
        exit 0
    }
    if (!(Test-Path -LiteralPath $publisherRoot)) { New-Item -ItemType Directory -Path $publisherRoot | Out-Null }
    if ((Get-Item -LiteralPath $publisherRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The signing directory must not be a redirected path.' }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))) {
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    }
    Set-Acl -LiteralPath $publisherRoot -AclObject $acl
    $temporaryKey = Join-Path $publisherRoot (([guid]::NewGuid().ToString()) + '.key')
    try {
        $generation = & node node_modules/@tauri-apps/cli/tauri.js signer generate --ci --write-keys $temporaryKey '--password=' 2>&1
        if ($LASTEXITCODE -ne 0) { throw 'Signing key generation failed. No key material is printed.' }
        $plain = [IO.File]::ReadAllBytes($temporaryKey)
        $protected = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        [IO.File]::WriteAllBytes($encryptedPath, $protected)
        [IO.File]::Copy(($temporaryKey + '.pub'), $publicPath, $false)
        Write-Output 'Signing identity created outside the repository and protected with current-user Windows DPAPI.'
    } finally {
        if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
        if (Test-Path -LiteralPath $temporaryKey) { Remove-Item -LiteralPath $temporaryKey -Force }
        if (Test-Path -LiteralPath ($temporaryKey + '.pub')) { Remove-Item -LiteralPath ($temporaryKey + '.pub') -Force }
        $generation = $null
    }
    exit 0
}
if (!(Test-Path -LiteralPath $encryptedPath)) { throw 'Initialize the release signing identity once before publishing. Never replace an existing production key.' }
$previousKey = $env:TAURI_SIGNING_PRIVATE_KEY
$previousPassword = $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
try {
    $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($encryptedPath), $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $env:TAURI_SIGNING_PRIVATE_KEY = [Text.Encoding]::UTF8.GetString($plain)
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
    if ($Mode -eq 'github-secret') {
        # gh encrypts this stdin value for GitHub Actions. Never put it in argv/logs.
        $env:TAURI_SIGNING_PRIVATE_KEY | & gh secret set TAURI_SIGNING_PRIVATE_KEY --repo Ximeeek/xim3k-hub
        if ($LASTEXITCODE -ne 0) { throw 'GitHub Actions signing-secret upload failed.' }
        Write-Output 'GitHub Actions signing secret saved.'
    } else {
        & npm run desktop:build -- @BuildArguments
        if ($LASTEXITCODE -ne 0) { throw 'Signed production build failed.' }
    }
} finally {
    $env:TAURI_SIGNING_PRIVATE_KEY = $previousKey
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $previousPassword
    if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
}
