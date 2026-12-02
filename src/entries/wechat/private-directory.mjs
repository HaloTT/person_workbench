import { execFile } from "node:child_process";
import { chmod, lstat } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// NTFS ignores Unix creation modes. Limit inheritance to the operator, SYSTEM and
// Administrators in this component's dedicated state directory only.
const privateAcl = `
$ErrorActionPreference = 'Stop'
$dir = [IO.DirectoryInfo]::new($env:WORKBENCH_PRIVATE_WECHAT_DIR)
if ($dir.Name -ne 'wechat' -or !$dir.Exists -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected state directory' }
$acl = $dir.GetAccessControl()
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($id in @($current,'S-1-5-18','S-1-5-32-544')) {
  $sid = [Security.Principal.SecurityIdentifier]::new($id)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',$inherit,'None','Allow')
  $acl.AddAccessRule($rule)
}
$dir.SetAccessControl($acl)
`;

export async function protectWechatDirectory(directory) {
  if (basename(directory) !== "wechat" || !(await lstat(directory)).isDirectory()) {
    throw new Error("微信专用目录无效。");
  }
  if (process.platform !== "win32") return chmod(directory, 0o700);
  try {
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", privateAcl], {
      windowsHide: true, timeout: 15_000, env: { ...process.env, WORKBENCH_PRIVATE_WECHAT_DIR: directory },
    });
  } catch {
    throw new Error("不能将微信专用目录限制为当前用户访问，请检查该目录的 NTFS 权限。");
  }
}
