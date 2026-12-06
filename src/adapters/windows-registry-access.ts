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
foreach ($entry in (ConvertFrom-Json $env:RUNNER_REGISTRY_PATHS)) {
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
  if (($item.PSIsContainer -ne $entry.directory) -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { exit 1 }
  if ($entry.protect) { Set-Acl -LiteralPath $path -AclObject $security }
  $acl = Get-Acl -LiteralPath $path
  if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
  $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  $allowed = @($sid.Value)
  if ($entry.parent) { $allowed += @('S-1-5-18', 'S-1-5-32-544') }
  if (-not ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference -eq $sid })) { exit 1 }
  if ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed }) { exit 1 }
}
exit 0
`;

export async function verifyWindowsRegistryPaths(
  paths: RegistryPath[],
): Promise<void> {
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  await promisify(execFile)(
    join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, RUNNER_REGISTRY_PATHS: JSON.stringify(paths) },
      windowsHide: true,
      timeout: 10000,
    },
  );
}
