param(
  [Parameter(Mandatory=$true)][string]$Action,
  [int]$X = 0,
  [int]$Y = 0,
  [int]$W = 0,
  [int]$H = 0,
  [string]$Path = "",
  [int]$TargetPid = 0,
  [long]$Hwnd = 0,
  [string]$TargetPath = ""
)

Add-Type -AssemblyName System.Drawing

if (-not ("StrataWin32" -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class StrataWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }

  public static List<long> FindTopWindowsOfPid(int targetPid) {
    var list = new List<long>();
    EnumWindows((h, l) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if ((int)pid == targetPid) list.Add(h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
}

[StrataWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

switch ($Action) {
  "capture" {
    $bmp = New-Object System.Drawing.Bitmap($W, $H)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($X, $Y, 0, 0, (New-Object System.Drawing.Size($W, $H)))
    $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    Write-Output "saved $Path"
  }
  "wind" {
    [StrataWin32]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
    [StrataWin32]::keybd_event(0x44, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [StrataWin32]::keybd_event(0x44, 0, 2, [UIntPtr]::Zero)
    [StrataWin32]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
    Write-Output "win+d sent"
  }
  "cursor-move" {
    [StrataWin32]::SetCursorPos($X, $Y) | Out-Null
    Write-Output "cursor moved to $X,$Y"
  }
  "cursor-get" {
    $p = New-Object StrataWin32+POINT
    [StrataWin32]::GetCursorPos([ref]$p) | Out-Null
    Write-Output "$($p.X),$($p.Y)"
  }
  "win-info" {
    $h = [IntPtr]$Hwnd
    $r = New-Object StrataWin32+RECT
    [StrataWin32]::GetWindowRect($h, [ref]$r) | Out-Null
    $vis = [StrataWin32]::IsWindowVisible($h)
    $ico = [StrataWin32]::IsIconic($h)
    $sb = New-Object System.Text.StringBuilder 256
    [StrataWin32]::GetClassName($h, $sb, 256) | Out-Null
    Write-Output "$($r.Left),$($r.Top),$($r.Right),$($r.Bottom),$vis,$ico,$($sb.ToString())"
  }
  "proc-windows" {
    $hs = [StrataWin32]::FindTopWindowsOfPid($TargetPid)
    $items = @()
    foreach ($h in $hs) {
      $r = New-Object StrataWin32+RECT
      [StrataWin32]::GetWindowRect([IntPtr]$h, [ref]$r) | Out-Null
      $vis = [StrataWin32]::IsWindowVisible([IntPtr]$h)
      $sb = New-Object System.Text.StringBuilder 256
      [StrataWin32]::GetClassName([IntPtr]$h, $sb, 256) | Out-Null
      $items += [PSCustomObject]@{ hwnd = $h; left = $r.Left; top = $r.Top; right = $r.Right; bottom = $r.Bottom; visible = $vis; cls = $sb.ToString() }
    }
    $items | ConvertTo-Json -Compress
  }
  "move-window" {
    [StrataWin32]::MoveWindow([IntPtr]$Hwnd, $X, $Y, $W, $H, $true) | Out-Null
    [StrataWin32]::SetForegroundWindow([IntPtr]$Hwnd) | Out-Null
    Write-Output "window moved"
  }
  "screen-info" {
    Add-Type -AssemblyName System.Windows.Forms
    $s = [System.Windows.Forms.Screen]::PrimaryScreen
    Write-Output (@{ w = $s.Bounds.Width; h = $s.Bounds.Height; wl = $s.WorkingArea.Left; wt = $s.WorkingArea.Top; wr = $s.WorkingArea.Right; wb = $s.WorkingArea.Bottom } | ConvertTo-Json -Compress)
  }
  "compare" {
    $a = New-Object System.Drawing.Bitmap($Path)
    $b = New-Object System.Drawing.Bitmap($TargetPath)
    $sum = 0.0; $n = 0
    for ($x = $X; $x -lt ($W - $X); $x += 7) {
      for ($y = $Y; $y -lt ($H - $Y); $y += 7) {
        $pa = $a.GetPixel($x, $y); $pb = $b.GetPixel($x, $y)
        $sum += [Math]::Abs($pa.R - $pb.R) + [Math]::Abs($pa.G - $pb.G) + [Math]::Abs($pa.B - $pb.B)
        $n += 3
      }
    }
    $a.Dispose(); $b.Dispose()
    Write-Output ("{0:N2}" -f ($sum / $n))
  }
}
