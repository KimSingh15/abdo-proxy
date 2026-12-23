#!/usr/bin/env node
/**
 * Builds the standalone, zero-secret Windows PowerShell scripts from src/ and public/:
 *   install-abdo-proxy.ps1 - fresh install / add providers
 *   update-abdo-proxy.ps1  - upgrade an existing Abdo Proxy install, preserving config
 *
 * Run: npm run build:ps1
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installOutPath = path.join(repoRoot, 'install-abdo-proxy.ps1');
const updateOutPath = path.join(repoRoot, 'update-abdo-proxy.ps1');

const serverMjs = fs.readFileSync(path.join(repoRoot, 'src', 'server.mjs'), 'utf8');
const dashboardMjs = fs.readFileSync(path.join(repoRoot, 'src', 'dashboard.mjs'), 'utf8');
const compactionMjs = fs.readFileSync(path.join(repoRoot, 'src', 'compaction.mjs'), 'utf8');
const summaryMjs = fs.readFileSync(path.join(repoRoot, 'src', 'summary.mjs'), 'utf8');
const dashboardHtml = fs.readFileSync(path.join(repoRoot, 'public', 'dashboard.html'), 'utf8');

for (const [name, txt] of [
  ['src/server.mjs', serverMjs],
  ['src/dashboard.mjs', dashboardMjs],
  ['src/compaction.mjs', compactionMjs],
  ['src/summary.mjs', summaryMjs],
  ['public/dashboard.html', dashboardHtml],
]) {
  if (/^'@/m.test(txt)) {
    throw new Error(`${name} contains a line starting with '@ which breaks PowerShell here-strings`);
  }
  if (/^"@/m.test(txt)) {
    throw new Error(`${name} contains a line starting with "@ which breaks PowerShell here-strings`);
  }
}

const toCrlf = (s) => s.replace(/\r?\n/g, '\r\n');
const payloads = {
  server: toCrlf(serverMjs),
  dashboard: toCrlf(dashboardMjs),
  compaction: toCrlf(compactionMjs),
  summary: toCrlf(summaryMjs),
  html: toCrlf(dashboardHtml),
};

const installHelp = `<#
.SYNOPSIS
    Abdo Proxy - Codex Retry Proxy & Live Browser Dashboard Installer
    Created by @abdelrhman0536 (Discord)

.DESCRIPTION
    Self-contained, zero-secret Windows setup script for Abdo Proxy:
      - Local retrying proxy for Codex CLI / Codex Desktop (OpenAI Responses API)
      - Automatically retries 408 / 425 / 429 / 500 / 502 / 503 / 504 / 520-529,
        network drops, and pre-content SSE disconnects with SSE heartbeat keepalives
      - Live browser monitoring dashboard (providers, model policy, retries, latency)
      - Supports adding ANY custom OpenAI-Responses-compatible API provider
      - Creates "Abdo Proxy" shortcuts on the Desktop and Start Menu; startup at
        Windows logon can be enabled/disabled here or later in Dashboard -> Settings
      - Never contains or leaks any author API keys or personal data

    For an existing older installation, use update-abdo-proxy.ps1 instead: it keeps
    your providers, API keys, model policy and Codex config while upgrading files.

.PARAMETER ProviderName
    Short provider/mode name (letters, numbers, hyphens, underscores).

.PARAMETER BaseUrl
    Upstream API base URL (e.g. https://api.example.com/v1).

.PARAMETER ApiKey
    API key for the provider (stored ONLY locally in config.json).
    In interactive mode it is prompted with masked SecureString input.

.PARAMETER Model
    Optional fixed model rewrite for this provider (leave blank to pass Codex's model through).

.PARAMETER ModelAliases
    Optional model alias hashtable, e.g. @{ 'gpt-6-luna' = 'gpt-6.3-astra' }.

.PARAMETER SetDefault
    Make the newly added provider the default in Codex config.toml and proxy config.json.

.PARAMETER AddProvider
    Add or update a custom provider without changing the existing default.

.PARAMETER InstallDir
    Installation directory (default: $env:USERPROFILE\\.codex\\abdo-proxy).

.PARAMETER Port
    Local proxy port. 0 (default) reuses the existing install's port, or 8787 on a fresh install.

.PARAMETER DashboardPort
    Local dashboard port. 0 (default) reuses the existing launcher's port, or 8788 on a fresh install.

.PARAMETER SkipCodexConfig
    Do not modify ~/.codex/config.toml (proxy & dashboard only).

.PARAMETER Startup
    Enable automatic startup when Windows starts (skips the interactive question).

.PARAMETER NoStartup
    Disable automatic startup when Windows starts (skips the interactive question).

.PARAMETER NoDesktopShortcut
    Do not create the "Abdo Proxy" shortcut on the Desktop.

.PARAMETER NoStartMenuShortcut
    Do not create the "Abdo Proxy" shortcut in the Start Menu.

.PARAMETER NoStart
    Install files and config only; do not start background processes now.

.PARAMETER NoOpenBrowser
    Do not automatically open the dashboard URL in the browser when done.

.EXAMPLE
    .\\install-abdo-proxy.ps1
    Interactive setup: install Abdo Proxy, add one or more custom API providers, choose
    whether to start with Windows, create shortcuts, and open the dashboard.

.EXAMPLE
    .\\install-abdo-proxy.ps1 -NoStartup
    Fresh install that will NOT run automatically when Windows starts. You can turn it
    on later in Dashboard -> Settings.

.EXAMPLE
    .\\install-abdo-proxy.ps1 -AddProvider
    Interactively add another custom API provider to an existing Abdo Proxy setup.

.EXAMPLE
    .\\install-abdo-proxy.ps1 -ProviderName myapi -BaseUrl https://api.example.com/v1 -ApiKey "sk-your-key" -SetDefault
    Non-interactive setup for a single custom provider.
#>
[CmdletBinding()]
param(
    [string]$ProviderName = "",
    [string]$BaseUrl = "",
    [string]$ApiKey = "",
    [string]$Model = "",
    [hashtable]$ModelAliases = @{},
    [switch]$SetDefault,
    [switch]$AddProvider,
    [string]$InstallDir = (Join-Path $env:USERPROFILE ".codex\\abdo-proxy"),
    [int]$Port = 0,
    [int]$DashboardPort = 0,
    [switch]$SkipCodexConfig,
    [switch]$Startup,
    [switch]$NoStartup,
    [switch]$NoDesktopShortcut,
    [switch]$NoStartMenuShortcut,
    [switch]$NoStart,
    [switch]$NoOpenBrowser
)`;

const updateHelp = `<#
.SYNOPSIS
    Abdo Proxy - Updater for Existing Older Installations
    Created by @abdelrhman0536 (Discord)

.DESCRIPTION
    Upgrades an existing Abdo Proxy installation to the current version:
      - Keeps ALL existing providers, API keys, active provider, whitelists/blocklists,
        aliases and custom tuning from config.json (never prints or embeds keys)
      - Backs up the old runtime and config under <InstallDir>\\backups\\update-<timestamp>
      - Replaces server.mjs, dashboard.mjs, dashboard.html and hidden launchers
      - Updates Codex config.toml provider URLs/profiles (unless -SkipCodexConfig)
      - Repairs the "Abdo Proxy" Desktop + Start Menu shortcuts
      - Keeps your existing Windows startup preference (or override with -Startup / -NoStartup)
      - Restarts the proxy + dashboard and opens the dashboard unless -NoStart/-NoOpenBrowser

    Use install-abdo-proxy.ps1 for a fresh machine. Use install-abdo-proxy.ps1 -AddProvider
    to add another provider after updating.

.PARAMETER InstallDir
    Existing installation directory (default: $env:USERPROFILE\\.codex\\abdo-proxy).
    Must contain config.json from the older Abdo Proxy version.

.PARAMETER Port
    Local proxy port. 0 (default) keeps the existing config.json / launcher port.

.PARAMETER DashboardPort
    Local dashboard port. 0 (default) keeps the existing launcher port.

.PARAMETER SkipCodexConfig
    Do not modify ~/.codex/config.toml (proxy & dashboard updates only).

.PARAMETER Startup
    Force-enable automatic startup when Windows starts.

.PARAMETER NoStartup
    Force-disable automatic startup when Windows starts.

.PARAMETER NoDesktopShortcut
    Do not create/repair the "Abdo Proxy" shortcut on the Desktop.

.PARAMETER NoStartMenuShortcut
    Do not create/repair the "Abdo Proxy" shortcut in the Start Menu.

.PARAMETER NoStart
    Update files/config only; do not start background processes now.

.PARAMETER NoOpenBrowser
    Do not automatically open the dashboard URL in the browser when done.

.EXAMPLE
    .\\update-abdo-proxy.ps1
    Upgrade the default installation (%USERPROFILE%\\.codex\\abdo-proxy), preserving all providers and keys.

.EXAMPLE
    .\\update-abdo-proxy.ps1 -InstallDir "D:\\AbdoProxy" -NoStartup
    Upgrade a custom install location and force automatic startup off.

.EXAMPLE
    .\\update-abdo-proxy.ps1 -Port 9787 -DashboardPort 9788
    Upgrade and move the local ports to 9787 (proxy) and 9788 (dashboard).
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:USERPROFILE ".codex\\abdo-proxy"),
    [int]$Port = 0,
    [int]$DashboardPort = 0,
    [switch]$SkipCodexConfig,
    [switch]$Startup,
    [switch]$NoStartup,
    [switch]$NoDesktopShortcut,
    [switch]$NoStartMenuShortcut,
    [switch]$NoStart,
    [switch]$NoOpenBrowser
)`;

const providerFunctions = `
function ConvertFrom-SecureToPlain([Security.SecureString]$Sec) {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Sec)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

function Normalize-BaseUrl([string]$Raw, [switch]$Interactive) {
    $u = $Raw.Trim().TrimEnd('/')
    if ($u -notmatch '^https?://') {
        throw "Base URL must start with http:// or https://"
    }
    try {
        $uri = [Uri]$u
        if ($uri.AbsolutePath -eq '/' -or $uri.AbsolutePath -eq '') {
            if ($Interactive) {
                $ans = Read-Host "  Base URL has no /v1 path. Append /v1 -> '$u/v1'? [Y/n]"
                if ($ans -eq '' -or $ans -match '^[Yy]') {
                    $u = "$u/v1"
                }
            } else {
                $u = "$u/v1"
            }
        }
    } catch {
        throw "Invalid URL: $Raw"
    }
    return $u.TrimEnd('/')
}

function Read-CustomProviderInteractive {
    Write-Host ""
    Write-Host "  --- Add a Custom API Provider ---" -ForegroundColor Yellow

    while ($true) {
        $name = (Read-Host "  Provider name (e.g. myapi, backup) [custom]").Trim()
        if (-not $name) { $name = "custom" }
        if ($name -match '^[A-Za-z0-9_-]+$') { break }
        Write-WarnLine "Use only letters, numbers, hyphens (-), or underscores (_)."
    }

    while ($true) {
        $rawUrl = (Read-Host "  API base URL (e.g. https://api.example.com/v1)").Trim()
        if (-not $rawUrl) {
            Write-WarnLine "Base URL is required."
            continue
        }
        try {
            $normUrl = Normalize-BaseUrl -Raw $rawUrl -Interactive
            break
        } catch {
            Write-WarnLine $_.Exception.Message
        }
    }

    while ($true) {
        $secKey = Read-Host "  API key (input hidden, stored locally only)" -AsSecureString
        $plainKey = (ConvertFrom-SecureToPlain $secKey).Trim()
        if ($plainKey) { break }
        Write-WarnLine "API key cannot be empty."
    }

    $mdl = (Read-Host "  Optional fixed model override (Enter to pass Codex model through)").Trim()

    $aliasMap = @{}
    $aliasRaw = (Read-Host "  Optional model aliases (e.g. gpt-6-luna=gpt-6.3-astra, comma-separated, Enter to skip)").Trim()
    if ($aliasRaw) {
        foreach ($pair in ($aliasRaw -split ',')) {
            $kv = $pair.Split('=', 2)
            if ($kv.Count -eq 2 -and $kv[0].Trim() -and $kv[1].Trim()) {
                $aliasMap[$kv[0].Trim()] = $kv[1].Trim()
            }
        }
    }

    $entry = [ordered]@{
        name        = $name
        baseUrl     = $normUrl
        bearerToken = $plainKey
    }
    if ($mdl) { $entry["model"] = $mdl }
    if ($aliasMap.Count -gt 0) { $entry["modelAliases"] = $aliasMap }
    return $entry
}`;

const commonFunctions = `function Write-Step([string]$Msg) {
    Write-Host "  [+] $Msg" -ForegroundColor Cyan
}

function Write-Ok([string]$Msg) {
    Write-Host "  [OK] $Msg" -ForegroundColor Green
}

function Write-WarnLine([string]$Msg) {
    Write-Host "  [!] $Msg" -ForegroundColor Yellow
}

function Protect-FileAcl([string]$Path) {
    try {
        & icacls $Path /inheritance:r /grant:r "\${env:USERNAME}:F" | Out-Null
    } catch {}
}

function Get-ConfigModes($Cfg) {
    $out = New-Object System.Collections.Generic.List[object]
    if ($null -ne $Cfg) {
        $names = @($Cfg.PSObject.Properties.Name)
        $src = $null
        if (($names -contains "modes") -and $Cfg.modes) {
            $src = $Cfg.modes
        } elseif (($names -contains "upstreams") -and $Cfg.upstreams) {
            $src = $Cfg.upstreams
        }
        foreach ($m in @($src)) {
            if ($null -ne $m -and $m.name -and $m.baseUrl) {
                $out.Add($m)
            }
        }
    }
    return $out.ToArray()
}

function Read-DetectedPort([string]$FilePath, [string]$EnvName, [int]$Fallback) {
    if (Test-Path -LiteralPath $FilePath) {
        try {
            $txt = [IO.File]::ReadAllText($FilePath, [Text.Encoding]::ASCII)
            $m = [regex]::Match($txt, [regex]::Escape($EnvName) + '"\\)\\s*=\\s*"(\\d+)"')
            if ($m.Success) {
                $v = 0
                if ([int]::TryParse($m.Groups[1].Value, [ref]$v) -and $v -ge 1 -and $v -le 65535) {
                    return $v
                }
            }
        } catch {}
    }
    return $Fallback
}

function Update-CodexConfigToml {
    param(
        [string]$Path,
        [array]$Modes,
        [string]$DefaultModeName,
        [int]$ProxyPort
    )

    if (-not (Test-Path -LiteralPath $CodexDir)) {
        New-Item -ItemType Directory -Path $CodexDir -Force | Out-Null
    }

    $content = ""
    if (Test-Path -LiteralPath $Path) {
        $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
        $bak = "$Path.bak-abdo-proxy-$stamp"
        Copy-Item -LiteralPath $Path -Destination $bak -Force
        Write-Ok "Backed up Codex config -> $bak"
        $content = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    }

    $lines = if ($content.Length -gt 0) { [regex]::Split($content, "\\r?\\n") } else { @() }
    $firstSectionIdx = $lines.Count
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^\\s*\\[') {
            $firstSectionIdx = $i
            break
        }
    }
    $topLines = New-Object System.Collections.Generic.List[string]
    $hasModelProvider = $false
    for ($i = 0; $i -lt $firstSectionIdx; $i++) {
        $ln = $lines[$i]
        if ($DefaultModeName -and $ln -match '^\\s*model_provider\\s*=') {
            $topLines.Add("model_provider = ""$DefaultModeName""")
            $hasModelProvider = $true
        } else {
            $topLines.Add($ln)
        }
    }
    if ($DefaultModeName -and -not $hasModelProvider) {
        $topLines.Insert(0, "model_provider = ""$DefaultModeName""")
    }

    $bodyLines = if ($firstSectionIdx -lt $lines.Count) { $lines[$firstSectionIdx..($lines.Count - 1)] } else { @() }
    $bodyText = ($bodyLines -join "\`n")

    foreach ($m in $Modes) {
        $pName = [string]$m.name
        $escName = [regex]::Escape($pName)
        $pattern = "(?ms)^\\s*(?:#[^\\n]*\\n)*\\s*\\[model_providers\\.$escName\\]\\s*\\n.*?(?=^\\s*\\[|\\z)"
        $bodyText = [regex]::Replace($bodyText, $pattern, "").TrimEnd()

        $block = @"

# Abdo Proxy ($DiscordTag) provider mode: $pName -> $($m.baseUrl)
# Real API key stays ONLY inside $ConfigJsonPath
[model_providers.$pName]
name = "$pName (Abdo Proxy)"
base_url = "http://127.0.0.1:$ProxyPort/m/$pName/v1"
wire_api = "responses"
experimental_bearer_token = "local-$pName-proxy"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 5
stream_max_retries = 5
stream_idle_timeout_ms = 300000
"@
        $bodyText = ($bodyText.TrimEnd() + "\`n" + $block.TrimStart()).TrimEnd()

        $profilePath = Join-Path $CodexDir "$pName.config.toml"
        $profileBody = @(
            "# Codex profile for Abdo Proxy ($DiscordTag) provider '$pName': codex -p $pName"
            "model_provider = ""$pName"""
            "model_reasoning_effort = ""high"""
        ) -join "\`r\`n"
        [IO.File]::WriteAllText($profilePath, $profileBody + "\`r\`n", (New-Object Text.UTF8Encoding($false)))
    }

    $finalText = (($topLines -join "\`n").TrimEnd() + "\`n\`n" + $bodyText.TrimStart() + "\`n") -replace "\\r?\\n", "\`r\`n"
    [IO.File]::WriteAllText($Path, $finalText, (New-Object Text.UTF8Encoding($false)))
    Write-Ok "Updated $Path (default model_provider = ""$DefaultModeName"")"
}

function Stop-RelayProcesses([string]$Dir) {
    $escaped = [regex]::Escape($Dir)
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and ($_.CommandLine -match $escaped) } |
        ForEach-Object {
            try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
        }
}

function Wait-HttpOk([string]$Url, [int]$TimeoutSec = 15) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $r = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 2
            if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300) { return $true }
        } catch {}
        Start-Sleep -Milliseconds 350
    }
    return $false
}

$StartupValueServer = if ($env:ABDO_PROXY_STARTUP_VALUE_SERVER) { $env:ABDO_PROXY_STARTUP_VALUE_SERVER } else { "AbdoProxyServer" }
$StartupValueDashboard = if ($env:ABDO_PROXY_STARTUP_VALUE_DASHBOARD) { $env:ABDO_PROXY_STARTUP_VALUE_DASHBOARD } else { "AbdoProxyDashboard" }

function Test-AnyStartupEntry {
    try {
        $p = Get-ItemProperty -LiteralPath $RunKey -ErrorAction SilentlyContinue
        if (-not $p) { return $false }
        $names = @($p.PSObject.Properties.Name)
        return (($names -contains $StartupValueServer) -or ($names -contains $StartupValueDashboard))
    } catch {
        return $false
    }
}

function Set-AbdoStartupEntries([string]$Dir) {
    if (-not (Test-Path -LiteralPath $RunKey)) {
        New-Item -Path $RunKey -Force | Out-Null
    }
    Set-ItemProperty -LiteralPath $RunKey -Name $StartupValueServer -Value ("wscript.exe """ + (Join-Path $Dir "start-hidden.vbs") + """")
    Set-ItemProperty -LiteralPath $RunKey -Name $StartupValueDashboard -Value ("wscript.exe """ + (Join-Path $Dir "start-dashboard-hidden.vbs") + """")
}

function Remove-AbdoStartupEntries {
    foreach ($name in @($StartupValueServer, $StartupValueDashboard)) {
        try {
            Remove-ItemProperty -LiteralPath $RunKey -Name $name -ErrorAction SilentlyContinue
        } catch {}
    }
}

function New-AbdoShortcut {
    param(
        [string]$LinkPath,
        [string]$LauncherPath,
        [string]$WorkDir,
        [string]$Description
    )
    $parent = Split-Path -Parent $LinkPath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($LinkPath)
    $sc.TargetPath = Join-Path $env:SystemRoot "System32\\wscript.exe"
    $sc.Arguments = '"' + $LauncherPath + '"'
    $sc.WorkingDirectory = $WorkDir
    $sc.Description = $Description
    $sc.Save()
}

function Create-AbdoShortcuts {
    param(
        [string]$Dir,
        [string]$Description,
        [switch]$SkipDesktop,
        [switch]$SkipStartMenu
    )
    $launcher = Join-Path $Dir "start-abdo-proxy.vbs"
    if (-not $SkipDesktop) {
        try {
            $desktop = if ($env:ABDO_PROXY_DESKTOP_DIR) { $env:ABDO_PROXY_DESKTOP_DIR } else { [Environment]::GetFolderPath("Desktop") }
            if (-not $desktop) { throw "Desktop folder was not found." }
            $lnkPath = Join-Path $desktop "Abdo Proxy.lnk"
            New-AbdoShortcut -LinkPath $lnkPath -LauncherPath $launcher -WorkDir $Dir -Description $Description
            Write-Ok "Created Desktop shortcut -> $lnkPath"
        } catch {
            Write-WarnLine "Could not create Desktop shortcut: $($_.Exception.Message)"
        }
    }
    if (-not $SkipStartMenu) {
        try {
            $programs = if ($env:ABDO_PROXY_STARTMENU_DIR) { $env:ABDO_PROXY_STARTMENU_DIR } else { [Environment]::GetFolderPath("Programs") }
            if (-not $programs) { throw "Start Menu Programs folder was not found." }
            $lnkPath = Join-Path $programs "Abdo Proxy.lnk"
            New-AbdoShortcut -LinkPath $lnkPath -LauncherPath $launcher -WorkDir $Dir -Description $Description
            Write-Ok "Created Start Menu shortcut -> $lnkPath"
        } catch {
            Write-WarnLine "Could not create Start Menu shortcut: $($_.Exception.Message)"
        }
    }
}

function Backup-ExistingInstall([string]$Dir) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $backupDir = Join-Path (Join-Path $Dir "backups") "update-$stamp"
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    foreach ($name in @("server.mjs", "compaction.mjs", "summary.mjs", "dashboard.mjs", "dashboard.html", "config.json", "start-hidden.vbs", "start-dashboard-hidden.vbs", "start-abdo-proxy.vbs")) {
        $src = Join-Path $Dir $name
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $backupDir $name) -Force
        }
    }
    $bakCfg = Join-Path $backupDir "config.json"
    if (Test-Path -LiteralPath $bakCfg) {
        Protect-FileAcl -Path $bakCfg
    }
    return $backupDir
}`;

function buildPs1(mode) {
  const isUpdate = mode === 'update';

  const loadExistingBlock = isUpdate
    ? `Write-Step "Checking existing $BrandName installation at $InstallDir ..."
if (-not (Test-Path -LiteralPath $ConfigJsonPath)) {
    throw "No existing Abdo Proxy installation found at $InstallDir (config.json is missing). Run .\\install-abdo-proxy.ps1 for a fresh install, or pass -InstallDir pointing to your existing installation."
}
try {
    $oldCfg = Get-Content -LiteralPath $ConfigJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    throw "Could not parse existing config.json at $ConfigJsonPath. Nothing was changed. Fix or restore the file, then run the updater again."
}
if ($null -eq $oldCfg -or $oldCfg -isnot [System.Management.Automation.PSCustomObject]) {
    throw "Existing config.json at $ConfigJsonPath is not a valid configuration object. Nothing was changed."
}
$existingModes = @(Get-ConfigModes $oldCfg)
if ($existingModes.Count -eq 0 -and ($oldCfg.PSObject.Properties.Name -contains "upstream") -and $oldCfg.upstream) {
    $existingModes = @([pscustomobject]@{ name = "default"; baseUrl = [string]$oldCfg.upstream })
}
if ($existingModes.Count -eq 0) {
    throw "Existing config.json has no providers to preserve. Run .\\install-abdo-proxy.ps1 to configure a provider first."
}
$existingDefault = ""
if ($oldCfg.PSObject.Properties.Name -contains "defaultMode") {
    $existingDefault = [string]$oldCfg.defaultMode
} elseif ($oldCfg.PSObject.Properties.Name -contains "activeUpstream") {
    $existingDefault = [string]$oldCfg.activeUpstream
}
$existingNames = @($existingModes | ForEach-Object { [string]$_.name })
if (-not $existingDefault -or ($existingNames -notcontains $existingDefault)) {
    $existingDefault = [string]$existingModes[0].name
}
$defaultMode = $existingDefault
Write-Ok "Found existing installation with $($existingModes.Count) provider(s); active provider: $defaultMode"`
    : `$oldCfg = $null
$existingModes = @()
$existingDefault = ""
if (Test-Path -LiteralPath $ConfigJsonPath) {
    try {
        $parsedOld = Get-Content -LiteralPath $ConfigJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -eq $parsedOld -or $parsedOld -isnot [System.Management.Automation.PSCustomObject]) {
            throw "config.json is not an object"
        }
        $oldCfg = $parsedOld
        $existingModes = @(Get-ConfigModes $oldCfg)
        if ($oldCfg.PSObject.Properties.Name -contains "defaultMode") {
            $existingDefault = [string]$oldCfg.defaultMode
        } elseif ($oldCfg.PSObject.Properties.Name -contains "activeUpstream") {
            $existingDefault = [string]$oldCfg.activeUpstream
        }
        Write-Ok "Loaded $($existingModes.Count) existing provider(s) from config.json"
    } catch {
        $oldCfg = $null
        $existingModes = @()
        $existingDefault = ""
        Write-WarnLine "Existing config.json could not be parsed; a fresh one will be created."
    }
}`;

  const preWriteBlock = isUpdate
    ? `Write-Step "Stopping any running $BrandName processes for this install..."
Stop-RelayProcesses -Dir $InstallDir
Start-Sleep -Milliseconds 450
$backupDir = Backup-ExistingInstall -Dir $InstallDir
Write-Ok "Backed up previous runtime + config -> $backupDir"`
    : `New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null`;

  const configBlock = isUpdate
    ? `$configMap = [ordered]@{}
foreach ($prop in $oldCfg.PSObject.Properties) {
    $configMap[$prop.Name] = $prop.Value
}
if (-not $configMap.Contains("host") -or -not $configMap["host"]) {
    $configMap["host"] = "127.0.0.1"
}
if (-not $configMap.Contains("blockedModels") -or $null -eq $configMap["blockedModels"]) {
    $configMap["blockedModels"] = @("gpt-6-luna")
}
foreach ($legacyKey in @("upstreams", "upstream", "activeUpstream")) {
    if ($configMap.Contains($legacyKey)) { $configMap.Remove($legacyKey) }
}
$configMap["port"] = $resolvedPort
$configMap["defaultMode"] = $defaultMode
$configMap["modes"] = @($existingModes)
$jsonText = $configMap | ConvertTo-Json -Depth 12
[IO.File]::WriteAllText($ConfigJsonPath, $jsonText + [Environment]::NewLine, $utf8NoBom)
Protect-FileAcl -Path $ConfigJsonPath
Write-Ok "Updated local config in place -> $ConfigJsonPath (providers, keys and policy preserved)"`
    : `$newProviders = New-Object System.Collections.Generic.List[object]
$providedAll = [bool]($ProviderName -and $BaseUrl -and $ApiKey)
if ($providedAll) {
    if ($ProviderName -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$') {
        throw "ProviderName must be 1-40 letters, numbers, dots, hyphens, or underscores, starting with a letter or number."
    }
    $normUrl = Normalize-BaseUrl -Raw $BaseUrl
    $entry = [ordered]@{
        name        = $ProviderName.Trim()
        baseUrl     = $normUrl
        bearerToken = $ApiKey.Trim()
    }
    if ($Model.Trim()) { $entry["model"] = $Model.Trim() }
    if ($ModelAliases -and $ModelAliases.Count -gt 0) { $entry["modelAliases"] = $ModelAliases }
    $newProviders.Add($entry)
} elseif ($ProviderName -or $BaseUrl -or $ApiKey) {
    throw "For non-interactive mode, provide all three of -ProviderName, -BaseUrl, and -ApiKey."
} else {
    do {
        $p = Read-CustomProviderInteractive
        $newProviders.Add($p)
        $more = Read-Host "  Add another custom API provider? [y/N]"
    } while ($more -match '^[Yy]')
}

$merged = New-Object System.Collections.Generic.List[object]
$newNames = @($newProviders | ForEach-Object { [string]$_.name })
foreach ($em in $existingModes) {
    if ($newNames -notcontains [string]$em.name) {
        $merged.Add($em)
    }
}
foreach ($np in $newProviders) {
    $merged.Add([pscustomobject]$np)
}

$defaultMode = ""
if ($SetDefault) {
    $defaultMode = [string]$newProviders[$newProviders.Count - 1].name
} elseif ($merged.Count -eq 1) {
    $defaultMode = [string]$merged[0].name
} elseif ($AddProvider -and $existingDefault -and (@($merged | ForEach-Object { [string]$_.name }) -contains $existingDefault)) {
    $defaultMode = $existingDefault
} else {
    Write-Host ""
    Write-Host "  Select default provider for plain 'codex':" -ForegroundColor Yellow
    for ($i = 0; $i -lt $merged.Count; $i++) {
        $mark = if ([string]$merged[$i].name -eq $existingDefault) { " (current default)" } else { "" }
        Write-Host ("    [{0}] {1} -> {2}{3}" -f ($i + 1), $merged[$i].name, $merged[$i].baseUrl, $mark)
    }
    $pick = Read-Host "  Enter number [1]"
    $pickIdx = 0
    if ([int]::TryParse($pick, [ref]$pickIdx) -and $pickIdx -ge 1 -and $pickIdx -le $merged.Count) {
        $defaultMode = [string]$merged[$pickIdx - 1].name
    } else {
        $defaultMode = [string]$merged[0].name
    }
}

if (Test-Path -LiteralPath $ConfigJsonPath) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $cfgBak = Join-Path $InstallDir "config.json.bak-$stamp"
    Copy-Item -LiteralPath $ConfigJsonPath -Destination $cfgBak -Force
    Protect-FileAcl -Path $cfgBak
    Write-Ok "Backed up previous config -> $cfgBak"
}

$configMap = [ordered]@{
    host                    = "127.0.0.1"
    port                    = $resolvedPort
    defaultMode             = $defaultMode
    blockedModels           = @("gpt-6-luna")
    modes                   = @($merged.ToArray())
    headerTimeoutMs         = 180000
    precommitStallTimeoutMs = 120000
    heartbeatIntervalMs     = 5000
    earlyHeadersGraceMs     = 3000
    backoffInitialMs        = 500
    backoffMaxMs            = 5000
    backoffJitter           = 0.25
    retryAfterMaxMs         = 60000
    logFile                 = "proxy.log"
}
if ($null -ne $oldCfg) {
    foreach ($prop in $oldCfg.PSObject.Properties) {
        switch ($prop.Name) {
            "modes" {}
            "upstreams" {}
            "upstream" {}
            "activeUpstream" {}
            "defaultMode" {}
            "port" {}
            "host" { if ($prop.Value) { $configMap["host"] = [string]$prop.Value } }
            "blockedModels" { if ($null -ne $prop.Value) { $configMap["blockedModels"] = $prop.Value } }
            default { $configMap[$prop.Name] = $prop.Value }
        }
    }
}
$configMap["port"] = $resolvedPort
$configMap["defaultMode"] = $defaultMode
$configMap["modes"] = @($merged.ToArray())
$jsonText = $configMap | ConvertTo-Json -Depth 12
[IO.File]::WriteAllText($ConfigJsonPath, $jsonText + [Environment]::NewLine, $utf8NoBom)
Protect-FileAcl -Path $ConfigJsonPath
Write-Ok "Saved local config -> $ConfigJsonPath (private to $env:USERNAME)"`;

  const startupBlock = isUpdate
    ? `if ($Startup) {
    Set-AbdoStartupEntries -Dir $InstallDir
    Write-Ok "Enabled Windows startup ($StartupValueServer + $StartupValueDashboard)"
} elseif ($NoStartup) {
    Remove-AbdoStartupEntries
    Write-Ok "Disabled Windows startup ($StartupValueServer + $StartupValueDashboard removed)"
} elseif (Test-AnyStartupEntry) {
    Set-AbdoStartupEntries -Dir $InstallDir
    Write-Ok "Preserved Windows startup (enabled) and pointed entries at $InstallDir"
} else {
    Write-Ok "Preserved Windows startup preference (disabled)"
}`
    : `$startupPromptNeeded = -not ($Startup -or $NoStartup)
if ($AddProvider -and $oldCfg -and @($existingModes).Count -gt 0) {
    $preserveStartup = Test-AnyStartupEntry
    $startupChoice = if ($Startup) { $true } elseif ($NoStartup) { $false } else { $preserveStartup }
    $startupSource = if ($Startup -or $NoStartup) { "set by option" } else { "preserved from existing install" }
} elseif ($providedAll) {
    $startupChoice = if ($NoStartup) { $false } else { $true }
    $startupSource = if ($Startup) { "enabled by -Startup" } elseif ($NoStartup) { "disabled by -NoStartup" } else { "enabled by default for non-interactive setup" }
} elseif ($Startup) {
    $startupChoice = $true
    $startupSource = "enabled by -Startup"
} elseif ($NoStartup) {
    $startupChoice = $false
    $startupSource = "disabled by -NoStartup"
} else {
    while ($true) {
        $ans = (Read-Host "  Start Abdo Proxy automatically when Windows starts? [Y/n]").Trim()
        if (-not $ans -or $ans -match '^[Yy]') { $startupChoice = $true; break }
        if ($ans -match '^[Nn]') { $startupChoice = $false; break }
        Write-WarnLine "Please answer Y (yes) or N (no)."
    }
    $startupSource = "chosen during install"
}
if ($startupChoice) {
    Set-AbdoStartupEntries -Dir $InstallDir
    Write-Ok "Windows startup enabled ($startupSource)"
} else {
    Remove-AbdoStartupEntries
    Write-Ok "Windows startup disabled ($startupSource)"
}
Write-Host "      Change this anytime in Dashboard -> Settings." -ForegroundColor DarkGray`;

  const summaryTail = isUpdate
    ? `Write-Host "  Updated   : existing providers, keys, policy and Codex config preserved" -ForegroundColor Green
Write-Host "  Add more  : .\\install-abdo-proxy.ps1 -AddProvider" -ForegroundColor Cyan
Write-Host "  Settings  : Dashboard -> Settings (startup toggle + shortcuts)" -ForegroundColor Cyan`
    : `Write-Host "  Add more  : .\\install-abdo-proxy.ps1 -AddProvider" -ForegroundColor Cyan
Write-Host "  Update    : .\\update-abdo-proxy.ps1 (for older installs)" -ForegroundColor Cyan
Write-Host "  Settings  : Dashboard -> Settings (startup toggle + shortcuts)" -ForegroundColor Cyan`;

  return `${isUpdate ? updateHelp : installHelp}

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($Startup -and $NoStartup) {
    throw "Use either -Startup or -NoStartup, not both."
}

$BrandName = "Abdo Proxy"
$DiscordTag = "@abdelrhman0536"
$SourceCodeUrl = "https://www.mediafire.com/folder/ihe0bizps8xvq/Abdo_Proxy_Source_Code"
$CodexDir = Join-Path $env:USERPROFILE ".codex"
$CodexConfigPath = Join-Path $CodexDir "config.toml"
if (-not [IO.Path]::IsPathRooted($InstallDir)) {
    $InstallDir = Join-Path (Get-Location).Path $InstallDir
}
$InstallDir = [IO.Path]::GetFullPath($InstallDir)
$ConfigJsonPath = Join-Path $InstallDir "config.json"
$RunKey = if ($env:ABDO_PROXY_RUN_KEY) { $env:ABDO_PROXY_RUN_KEY } else { "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" }
$utf8NoBom = New-Object Text.UTF8Encoding($false)

function Write-Banner {
    Write-Host ""
    Write-Host "  ======================================================" -ForegroundColor Cyan
    Write-Host "     ABDO PROXY  |  ${isUpdate ? 'Upgrade Existing Installation' : 'Codex Retry Proxy & Live Dashboard'}" -ForegroundColor Green
    Write-Host "     Created by Discord: $DiscordTag" -ForegroundColor Magenta
    Write-Host "  ======================================================" -ForegroundColor Cyan
    Write-Host "  No bundled API keys. All keys stay strictly on your PC." -ForegroundColor DarkGray
    Write-Host ""
}
${providerFunctions}
${commonFunctions}

Write-Banner

Write-Step "Checking Node.js runtime..."
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host ""
    Write-Host "  ERROR: Node.js (>= 20) is required but was not found in PATH." -ForegroundColor Red
    Write-Host "  Install it with:  winget install OpenJS.NodeJS.LTS" -ForegroundColor Yellow
    exit 1
}
$nodeExe = $nodeCmd.Source
$nodeVerRaw = (& $nodeExe -v).Trim()
$nodeMajor = [int](($nodeVerRaw -replace '^v', '').Split('.')[0])
if ($nodeMajor -lt 20) {
    Write-Host "  ERROR: Node.js >= 20 is required (found $nodeVerRaw)." -ForegroundColor Red
    exit 1
}
Write-Ok "Found Node.js $nodeVerRaw ($nodeExe)"

${loadExistingBlock}

$detectedProxyPort = Read-DetectedPort -FilePath (Join-Path $InstallDir "start-hidden.vbs") -EnvName "CHATFLOWAI_PROXY_PORT" -Fallback 8787
$configPort = 0
if ($null -ne $oldCfg -and ($oldCfg.PSObject.Properties.Name -contains "port")) {
    try { $configPort = [int]$oldCfg.port } catch { $configPort = 0 }
}
$resolvedPort = if ($Port -gt 0) { $Port } elseif ($configPort -ge 1 -and $configPort -le 65535) { $configPort } else { $detectedProxyPort }
$dashVbsPath = Join-Path $InstallDir "start-dashboard-hidden.vbs"
$detectedDashPort = 8788
if (Test-Path -LiteralPath $dashVbsPath) {
    $detectedDashPort = Read-DetectedPort -FilePath $dashVbsPath -EnvName "CHATFLOWAI_DASHBOARD_PORT" -Fallback 8788
} else {
    $detectedDashPort = Read-DetectedPort -FilePath (Join-Path $InstallDir "start-hidden.vbs") -EnvName "CHATFLOWAI_DASHBOARD_PORT" -Fallback 8788
}
$resolvedDashboardPort = if ($DashboardPort -gt 0) { $DashboardPort } else { $detectedDashPort }
if ($resolvedPort -lt 1 -or $resolvedPort -gt 65535) { throw "Port must be between 1 and 65535." }
if ($resolvedDashboardPort -lt 1 -or $resolvedDashboardPort -gt 65535) { throw "DashboardPort must be between 1 and 65535." }
if ($resolvedPort -eq $resolvedDashboardPort) { throw "Port and DashboardPort must be different." }
$ProxyUrl = "http://127.0.0.1:$resolvedPort"
$DashboardUrl = "http://127.0.0.1:$resolvedDashboardPort"

${preWriteBlock}

Write-Step "Installing $BrandName runtime files into $InstallDir ..."

$serverJsContent = @'
${payloads.server}
'@

$dashboardJsContent = @'
${payloads.dashboard}
'@

$compactionJsContent = @'
${payloads.compaction}
'@

$summaryJsContent = @'
${payloads.summary}
'@

$dashboardHtmlContent = @'
${payloads.html}
'@

[IO.File]::WriteAllText((Join-Path $InstallDir "server.mjs"), $serverJsContent, $utf8NoBom)
[IO.File]::WriteAllText((Join-Path $InstallDir "dashboard.mjs"), $dashboardJsContent, $utf8NoBom)
[IO.File]::WriteAllText((Join-Path $InstallDir "compaction.mjs"), $compactionJsContent, $utf8NoBom)
[IO.File]::WriteAllText((Join-Path $InstallDir "summary.mjs"), $summaryJsContent, $utf8NoBom)
[IO.File]::WriteAllText((Join-Path $InstallDir "dashboard.html"), $dashboardHtmlContent, $utf8NoBom)

$nodeExeVbs = $nodeExe.Replace('"', '""')
$startProxyVbs = @"
' Abdo Proxy ($DiscordTag) - hidden proxy launcher
Dim sh, fso, dir, nodeExe
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "$nodeExeVbs"
sh.CurrentDirectory = dir
sh.Environment("Process")("CHATFLOWAI_PROXY_PORT") = "$resolvedPort"
sh.Environment("Process")("CHATFLOWAI_DASHBOARD_PORT") = "$resolvedDashboardPort"
sh.Run """" & nodeExe & """ """ & dir & "\\server.mjs""", 0, False
"@

$startDashVbs = @"
' Abdo Proxy ($DiscordTag) - hidden dashboard launcher
Dim sh, fso, dir, nodeExe
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "$nodeExeVbs"
sh.CurrentDirectory = dir
sh.Environment("Process")("CHATFLOWAI_DASHBOARD_PORT") = "$resolvedDashboardPort"
sh.Environment("Process")("CHATFLOWAI_PROXY_URL") = "$ProxyUrl"
sh.Run """" & nodeExe & """ """ & dir & "\\dashboard.mjs""", 0, False
"@

$startAllVbs = @"
' Abdo Proxy ($DiscordTag) - one-click start + open dashboard
Dim sh, fso, dir
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Function IsUp(url)
  On Error Resume Next
  Dim http
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 1000, 1000, 1000, 1000
  http.Open "GET", url, False
  http.Send
  IsUp = (Err.Number = 0 And http.Status = 200)
  Err.Clear
End Function
If Not IsUp("$ProxyUrl/__chatflowai/health") Then
  sh.Run "wscript.exe """ & dir & "\\start-hidden.vbs""", 0, False
  WScript.Sleep 1200
End If
If Not IsUp("$DashboardUrl/__dashboard/health") Then
  sh.Run "wscript.exe """ & dir & "\\start-dashboard-hidden.vbs""", 0, False
  WScript.Sleep 1200
End If
sh.Run "$DashboardUrl/", 1, False
"@

[IO.File]::WriteAllText((Join-Path $InstallDir "start-hidden.vbs"), $startProxyVbs, [Text.Encoding]::ASCII)
[IO.File]::WriteAllText((Join-Path $InstallDir "start-dashboard-hidden.vbs"), $startDashVbs, [Text.Encoding]::ASCII)
[IO.File]::WriteAllText((Join-Path $InstallDir "start-abdo-proxy.vbs"), $startAllVbs, [Text.Encoding]::ASCII)
Write-Ok "Wrote server.mjs, dashboard.mjs, dashboard.html, and hidden launchers"

${configBlock}

if (-not $SkipCodexConfig) {
    Write-Step "Configuring Codex providers & profiles..."
    Update-CodexConfigToml -Path $CodexConfigPath -Modes @(${isUpdate ? '$existingModes' : '$merged.ToArray()'}) -DefaultModeName $defaultMode -ProxyPort $resolvedPort
}

Write-Step "Creating/refreshing Abdo Proxy shortcuts..."
Create-AbdoShortcuts -Dir $InstallDir -Description "Abdo Proxy - Codex Retry Proxy & Live Dashboard (Discord: $DiscordTag)" -SkipDesktop:$NoDesktopShortcut -SkipStartMenu:$NoStartMenuShortcut

Write-Step "Applying Windows startup preference..."
${startupBlock}

if (-not $NoStart) {
    Write-Step "Starting $BrandName proxy ($ProxyUrl) and dashboard ($DashboardUrl)..."
    Stop-RelayProcesses -Dir $InstallDir
    Start-Sleep -Milliseconds 500
    Start-Process -FilePath "wscript.exe" -ArgumentList ('"' + (Join-Path $InstallDir "start-hidden.vbs") + '"') -WindowStyle Hidden
    Start-Process -FilePath "wscript.exe" -ArgumentList ('"' + (Join-Path $InstallDir "start-dashboard-hidden.vbs") + '"') -WindowStyle Hidden

    $proxyOk = Wait-HttpOk "$ProxyUrl/__chatflowai/health" 15
    $dashOk = Wait-HttpOk "$DashboardUrl/__dashboard/health" 15
    if ($proxyOk) { Write-Ok "Proxy online at $ProxyUrl (default mode: $defaultMode)" } else { Write-WarnLine "Proxy did not answer health check yet." }
    if ($dashOk) { Write-Ok "Dashboard online at $DashboardUrl" } else { Write-WarnLine "Dashboard did not answer health check yet." }

    if ($dashOk -and -not $NoOpenBrowser) {
        Start-Process "$DashboardUrl/"
    }
}

Write-Host ""
Write-Host "  ======================================================" -ForegroundColor Green
Write-Host "     $BrandName is ${isUpdate ? 'updated and ready' : 'ready'}!  |  Discord: $DiscordTag" -ForegroundColor Green
Write-Host "  ======================================================" -ForegroundColor Green
Write-Host "  Dashboard : $DashboardUrl/" -ForegroundColor White
Write-Host "  Proxy URL : $ProxyUrl/v1  (default mode: $defaultMode)" -ForegroundColor White
Write-Host "  Config    : $ConfigJsonPath" -ForegroundColor DarkGray
Write-Host "  Switch    : codex -p <provider-name>" -ForegroundColor Cyan
${summaryTail}
Write-Host "  Source    : $SourceCodeUrl" -ForegroundColor DarkGray
Write-Host "              (full source code ZIP on MediaFire)" -ForegroundColor DarkGray
Write-Host ""
`;
}

for (const [outPath, mode] of [
  [installOutPath, 'install'],
  [updateOutPath, 'update'],
]) {
  const ps1 = buildPs1(mode);
  fs.writeFileSync(outPath, ps1, 'utf8');
  console.log(`Built ${outPath} (${ps1.length} bytes)`);
}
