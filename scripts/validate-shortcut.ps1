param([Parameter(Mandatory)][ValidateSet('Available', 'Registered')][string]$Expected)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Shortcut validation requires a disposable GitHub-hosted Windows runner.'
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class ShortcutProbe {
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool UnregisterHotKey(IntPtr hwnd, int id);

    public static bool Available() {
        // MOD_CONTROL | MOD_SHIFT, VK_M
        if (RegisterHotKey(IntPtr.Zero, 1, 0x0006, 0x4D)) {
            if (!UnregisterHotKey(IntPtr.Zero, 1))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            return true;
        }
        int error = Marshal.GetLastWin32Error();
        if (error == 1409) return false; // ERROR_HOTKEY_ALREADY_REGISTERED
        throw new System.ComponentModel.Win32Exception(error);
    }
}
'@

# Give the frontend time to register after the native scanner starts.
for ($i = 0; $i -lt 40; $i++) {
    if ([ShortcutProbe]::Available() -eq ($Expected -eq 'Available')) {
        Write-Output "Ctrl+Shift+M $Expected"
        exit 0
    }
    Start-Sleep -Milliseconds 250
}
throw "Expected Ctrl+Shift+M to be $Expected"
