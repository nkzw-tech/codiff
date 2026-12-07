// @ts-check
const { execFile } = require('node:child_process');
const { join } = require('node:path');
const { promisify } = require('node:util');

// Read the raw registry value so entries such as %USERPROFILE% keep expanding in
// future shells. The directory is data passed in the environment, never PowerShell code.
const addDirectory = `
$ErrorActionPreference = 'Stop'
$directory = $env:CODIFF_HELPER_DIRECTORY
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
  $path = $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  if (($path -split ';' | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\') }) -contains $directory.TrimEnd('\\')) { return }
  $next = if ($path) { $path.TrimEnd(';') + ';' + $directory } else { $directory }
  $key.SetValue('Path', $next, [Microsoft.Win32.RegistryValueKind]::ExpandString)
} finally { $key.Dispose() }
Add-Type -Namespace Codiff -Name Shell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);
'@
$result = [UIntPtr]::Zero
[void][Codiff.Shell]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
`;

/** @param {string} directory */
const installWindowsTerminalPath = async (directory) => {
  if (directory.includes(';')) throw new Error('Windows PATH entries cannot contain semicolons.');
  const powershell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
  await promisify(execFile)(
    powershell,
    ['-NoProfile', '-NonInteractive', '-Command', addDirectory],
    {
      env: { ...process.env, CODIFF_HELPER_DIRECTORY: directory },
      windowsHide: true,
    },
  );
};

module.exports = { installWindowsTerminalPath };
