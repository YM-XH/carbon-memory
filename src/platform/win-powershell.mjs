import path from 'node:path';
import { spawn } from 'node:child_process';

const PROFILE_REF_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function assertProfileRef(ref) {
  if (typeof ref !== 'string' || !PROFILE_REF_RE.test(ref)) {
    throw new Error(`Invalid credential ref: '${ref}'`);
  }
  return ref;
}

export function encodePowerShellBase64(scriptText) {
  return Buffer.from(String(scriptText), 'utf16le').toString('base64');
}

export function runPowerShellAsync(scriptText, { stdinText = null, timeoutMs = 25_000 } = {}) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Windows PowerShell operations require Windows.'));
  }
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const encoded = encodePowerShellBase64(scriptText);
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { shell: false, windowsHide: true, stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('PowerShell command timed out.'));
      else resolve({ status: code ?? 1, stdout, stderr });
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    }
  });
}

const CRED_PINVOKE_HEADER = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class YmCred {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct Credential {
        public UInt32 Flags; public UInt32 Type; public string TargetName; public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public UInt32 CredentialBlobSize; public IntPtr CredentialBlob; public UInt32 Persist;
        public UInt32 AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
    }
    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool Write(ref Credential c, UInt32 flags);
    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool Read(string target, UInt32 type, UInt32 flags, out IntPtr c);
    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool Delete(string target, UInt32 type, UInt32 flags);
    [DllImport("advapi32.dll", EntryPoint = "CredFree")]
    public static extern void Free(IntPtr p);
}
'@
`;

export async function hasCredentialAsync(ref) {
  const safe = assertProfileRef(ref);
  if (process.platform !== 'win32') return false;
  const script = `${CRED_PINVOKE_HEADER}
$p = [IntPtr]::Zero
if (-not [YmCred]::Read('YM-memory/learner/${safe}', 1, 0, [ref]$p)) {
  if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq 1168) { exit 2 }
  exit 1
}
[YmCred]::Free($p)
exit 0`;
  const res = await runPowerShellAsync(script);
  if (res.status === 0) return true;
  if (res.status === 2) return false;
  throw new Error('Windows Credential Manager check failed.');
}

export async function readCredentialAsync(ref) {
  const safe = assertProfileRef(ref);
  const script = `${CRED_PINVOKE_HEADER}
$p = [IntPtr]::Zero
if (-not [YmCred]::Read('YM-memory/learner/${safe}', 1, 0, [ref]$p)) { exit 2 }
try {
  $r = [Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][YmCred+Credential])
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringUni($r.CredentialBlob, $r.CredentialBlobSize / 2))
} finally { [YmCred]::Free($p) }`;
  const res = await runPowerShellAsync(script);
  if (res.status !== 0) throw new Error(`Credential not found for '${safe}'.`);
  return res.stdout.trim();
}

export async function writeCredentialAsync(ref, secret) {
  const safe = assertProfileRef(ref);
  if (typeof secret !== 'string' || /[\r\n]/.test(secret) || secret.trim().length < 1 || secret.trim().length > 1024) {
    throw new Error('Invalid API Key.');
  }
  const script = `${CRED_PINVOKE_HEADER}
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$raw = [Console]::In.ReadLine().Trim()
$sec = ConvertTo-SecureString $raw -AsPlainText -Force
$raw = $null
$buf = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($sec)
try {
  $c = New-Object YmCred+Credential
  $c.Type = 1; $c.TargetName = 'YM-memory/learner/${safe}'; $c.UserName = 'YM-memory'; $c.Persist = 2
  $c.CredentialBlobSize = $sec.Length * 2; $c.CredentialBlob = $buf
  if (-not [YmCred]::Write([ref]$c, 0)) { exit 1 }
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($buf)
  $sec.Dispose()
}`;
  const res = await runPowerShellAsync(script, { stdinText: `${secret.trim()}\n` });
  if (res.status !== 0) throw new Error('Windows Credential Manager write failed.');
  return true;
}

export async function deleteCredentialAsync(ref) {
  const safe = assertProfileRef(ref);
  const script = `${CRED_PINVOKE_HEADER}
if (-not [YmCred]::Delete('YM-memory/learner/${safe}', 1, 0)) {
  if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq 1168) { exit 2 }
  exit 1
}
exit 0`;
  const res = await runPowerShellAsync(script);
  return res.status === 0;
}

export async function getIdleMillisecondsAsync() {
  if (process.platform !== 'win32') return null;
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$idleMs = $null
if ([System.Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class YmIdle {
  [StructLayout(LayoutKind.Sequential)] private struct LastInput { public uint Size; public uint Tick; }
  [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInput i);
  [DllImport("kernel32.dll")] private static extern uint GetTickCount();
  public static long Ms() {
    var i = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
    if (!GetLastInputInfo(ref i)) return -1;
    uint e = unchecked(GetTickCount() - i.Tick);
    return e > Int32.MaxValue ? -1L : (long)e;
  }
}
'@
  $d = [YmIdle]::Ms()
  if ($d -ge 0) { $idleMs = $d }
}
@{ idleMs = $idleMs } | ConvertTo-Json -Compress`;
  const res = await runPowerShellAsync(script);
  if (res.status !== 0) return null;
  try { return JSON.parse(res.stdout).idleMs ?? null; } catch { return null; }
}

export async function manageScheduledTaskAsync(action, plan) {
  if (!['Status', 'Install', 'Uninstall', 'Plan'].includes(action)) {
    throw new Error(`Invalid scheduled task action: ${action}`);
  }
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$plan = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($plan.name -cnotmatch '^YM-memory-Dreaming-[0-9a-f]{16}$') { throw 'Invalid YM-memory task name.' }
$desc = "YM-memory Dreaming $($plan.name)"
$task = Get-ScheduledTask -TaskPath '\\' -ErrorAction SilentlyContinue | Where-Object TaskName -CEQ $plan.name

function BuildXml($p, $d) {
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $now = Get-Date
  $first = $now.AddMinutes(1).ToString('yyyy-MM-ddTHH:mm:ss')
  $checkMins = [Math]::Max(1, [int]$p.checkMinutes)
  $idleMins = [Math]::Max(1, [int]$p.idleMinutes)
  $interval = [System.Xml.XmlConvert]::ToString([TimeSpan]::FromMinutes($checkMins))
  $idle = [System.Xml.XmlConvert]::ToString([TimeSpan]::FromMinutes($idleMins))
  $conhost = Join-Path ([Environment]::GetFolderPath('System')) 'conhost.exe'
  if (Test-Path $conhost) {
    $q = [char]34
    $execCmd = $conhost
    $execArgs = "--headless $q$($p.command)$q $($p.arguments)"
  } else {
    $execCmd = $p.command
    $execArgs = $p.arguments
  }
  $cmd = [System.Security.SecurityElement]::Escape($execCmd)
  $args = [System.Security.SecurityElement]::Escape($execArgs)
  $wd = [System.Security.SecurityElement]::Escape($p.workingDirectory)
  return @"
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>$d</Description></RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition><Interval>$interval</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
      <StartBoundary>$first</StartBoundary><Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals><Principal id="InteractiveUser"><UserId>$user</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Hidden>true</Hidden>
    <IdleSettings><Duration>$idle</Duration><WaitTimeout>PT1H</WaitTimeout><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <Enabled>true</Enabled>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>
  </Settings>
  <Actions Context="InteractiveUser">
    <Exec><Command>$cmd</Command><Arguments>$args</Arguments><WorkingDirectory>$wd</WorkingDirectory></Exec>
  </Actions>
</Task>
"@
}

if ('${action}' -eq 'Plan') { @{ name = $plan.name; xml = (BuildXml $plan $desc) } | ConvertTo-Json -Compress; return }
if ('${action}' -eq 'Status') {
  if (-not $task) { @{ name = $plan.name; installed = $false; enabled = $false } | ConvertTo-Json -Compress; return }
  $exec = @($task.Actions)[0]
  @{ name = $plan.name; installed = $true; enabled = [bool]$task.Settings.Enabled; state = [string]$task.State; execute = $exec.Execute; arguments = $exec.Arguments } | ConvertTo-Json -Compress; return
}
if ('${action}' -eq 'Install') {
  $reg = Register-ScheduledTask -TaskName $plan.name -TaskPath '\\' -Xml (BuildXml $plan $desc) -Force
  @{ name = $plan.name; installed = $true; enabled = [bool]$reg.Settings.Enabled; state = [string]$reg.State } | ConvertTo-Json -Compress; return
}
if ('${action}' -eq 'Uninstall') {
  if ($task) { Unregister-ScheduledTask -TaskName $plan.name -TaskPath '\\' -Confirm:$false }
  @{ name = $plan.name; installed = $false; removed = [bool]$task } | ConvertTo-Json -Compress; return
}`;
  const res = await runPowerShellAsync(script, { stdinText: JSON.stringify(plan) });
  if (res.status !== 0) {
    throw new Error(`ScheduledTask ${action} failed: ${res.stderr.trim()}`);
  }
  return JSON.parse(res.stdout);
}
