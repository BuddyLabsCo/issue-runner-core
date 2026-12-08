import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

interface RegistryPath {
  path: string;
  directory: boolean;
  create?: boolean;
  protect?: boolean;
  parent?: boolean;
}

// Windows PowerShell uses .NET directory creation with an explicit security
// descriptor, so concurrent launches never see a newly created public directory.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
function Assert-RegistryPath($entry) {
  $path = $entry.path
  if ($entry.directory) {
    $security = New-Object System.Security.AccessControl.DirectorySecurity
    $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  } else {
    $security = New-Object System.Security.AccessControl.FileSecurity
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
  }
  $security.SetOwner($sid)
  $security.SetAccessRuleProtection($true, $false)
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inheritance, 'None', 'Allow')
  $security.AddAccessRule($rule)
  if ($entry.create -and -not (Test-Path -LiteralPath $path)) {
    [void][System.IO.Directory]::CreateDirectory($path, $security)
  }
  $item = Get-Item -LiteralPath $path -Force
  if (($item.PSIsContainer -ne $entry.directory) -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe registry path' }
  if ($entry.protect) { Set-Acl -LiteralPath $path -AclObject $security }
  $acl = Get-Acl -LiteralPath $path
  if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid) { throw 'Unsafe registry path' }
  $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  $allowed = @($sid.Value)
  if ($entry.parent) { $allowed += @('S-1-5-18', 'S-1-5-32-544') }
  if (-not ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference -eq $sid })) { throw 'Unsafe registry path' }
  if ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed }) { throw 'Unsafe registry path' }
}
$request = ConvertFrom-Json $env:RUNNER_REGISTRY_PATHS
if (-not $request.paths) { throw 'Missing registry paths' }
foreach ($entry in $request.paths) {
  Assert-RegistryPath $entry
}
if ($request.discoveryPattern) {
  $root = $request.paths[-1].path
  $valid = @(foreach ($runId in (Get-ChildItem -LiteralPath $root -Force -Name)) {
    if ($runId -cnotmatch $request.discoveryPattern) { continue }
    $directory = [System.IO.Path]::Combine($root, $runId)
    try {
      Assert-RegistryPath @{ path = $directory; directory = $true }
      Assert-RegistryPath @{ path = [System.IO.Path]::Combine($directory, 'connection.json'); directory = $false }
      $runId
    } catch {
      # An invalid or exited Run must not invalidate any other Run.
    }
  })
  ConvertTo-Json -InputObject $valid -Compress
}
exit 0
`;

async function runRegistryChecks(
  paths: RegistryPath[],
  discoveryPattern?: string,
): Promise<string> {
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const { stdout } = await promisify(execFile)(
    join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: {
        ...process.env,
        RUNNER_REGISTRY_PATHS: JSON.stringify({
          paths,
          discoveryPattern,
        }),
      },
      windowsHide: true,
      timeout: 10000,
    },
  );
  return stdout;
}

export async function verifyWindowsRegistryPaths(
  paths: RegistryPath[],
): Promise<void> {
  await runRegistryChecks(paths);
}

export async function listWindowsRegistryRuns(
  paths: RegistryPath[],
  uuid: RegExp,
): Promise<string[] | undefined> {
  let stdout: string;
  try {
    stdout = await runRegistryChecks(paths, uuid.source);
  } catch (error) {
    // A batch timeout must not hide independently verifiable Runs.
    if (error instanceof Error && "killed" in error && error.killed === true)
      return;
    throw error;
  }
  const output: unknown = JSON.parse(stdout);
  if (
    !Array.isArray(output) ||
    !output.every(
      (id: unknown): id is string => typeof id === "string" && uuid.test(id),
    )
  )
    throw new Error("Invalid registry verification result");
  return output;
}
