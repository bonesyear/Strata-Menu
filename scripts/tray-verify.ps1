param([Parameter(Mandatory=$true)][string]$Step)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class TrayV {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr menu);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetMenuString(IntPtr menu, uint id, StringBuilder sb, int max, uint flags);

  public static string Cls(IntPtr h) { var sb = new StringBuilder(128); GetClassName(h, sb, 128); return sb.ToString(); }
  public static List<IntPtr> FindVisible(string cls) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h) && Cls(h) == cls) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  public static List<string> ReadMenuTexts() {
    var texts = new List<string>();
    foreach (var mh in FindVisible("#32768")) {
      IntPtr hm = SendMessage(mh, 0x01E1, IntPtr.Zero, IntPtr.Zero); // MN_GETHMENU
      if (hm != IntPtr.Zero) {
        int n = GetMenuItemCount(hm);
        for (uint i = 0; i < n; i++) {
          var sb = new StringBuilder(256);
          GetMenuString(hm, i, sb, 256, 0x400); // MF_BYPOSITION
          texts.Add(sb.ToString());
        }
      }
    }
    return texts;
  }
}
'@
Add-Type -TypeDefinition $src -ReferencedAssemblies System.Drawing,System.Windows.Forms
[TrayV]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing

function Find-OverflowChevron {
  $shell = [TrayV]::FindWindow('Shell_TrayWnd', $null)
  if ($shell -eq [IntPtr]::Zero) { return $null }
  $el = [System.Windows.Automation.AutomationElement]::FromHandle($shell)
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'SystemTray.NormalButton')
  foreach ($b in $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {
    if ($b.Current.Name -match '显示隐藏|隐藏的图标|Hidden icons') { return $b }
  }
  return $null
}

function Find-TrayBtn {
  foreach ($h in [TrayV]::FindVisible('TopLevelWindowForOverflowXamlIsland')) {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    foreach ($b in $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) { if ($b.Current.Name -like '*Strata*') { return $b } }
  }
  foreach ($h in [TrayV]::FindVisible('NotifyIconOverflowWindow')) {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    foreach ($b in $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) { if ($b.Current.Name -like '*Strata*') { return $b } }
  }
  $shell = [TrayV]::FindWindow('Shell_TrayWnd', $null)
  if ($shell -ne [IntPtr]::Zero) {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($shell)
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    foreach ($b in $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) { if ($b.Current.Name -like '*Strata*') { return $b } }
  }
  return $null
}

function Get-TrayBtnVisible {
  $btn = Find-TrayBtn
  if ($btn) { return $btn }
  $ov = Find-OverflowChevron
  if ($ov) {
    $pat = $null
    if ($ov.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $pat.Invoke() }
    Start-Sleep -Milliseconds 1000
  }
  return (Find-TrayBtn)
}

$outDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'docs\verification-13-2'

if ($Step -eq 'menu') {
  $btn = Get-TrayBtnVisible
  if (-not $btn) { Write-Output '{"found":false}'; exit 0 }
  $r = $btn.Current.BoundingRectangle
  $cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
  [TrayV]::SetCursorPos($cx, $cy) | Out-Null
  Start-Sleep -Milliseconds 150
  [TrayV]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
  [TrayV]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 900
  $menusOpen = [TrayV]::FindVisible('#32768').Count
  $menuTexts = [TrayV]::ReadMenuTexts()
  $bmp = New-Object System.Drawing.Bitmap(700, 560)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen([Math]::Max(0, $cx - 380), [Math]::Max(0, $cy - 490), 0, 0, (New-Object System.Drawing.Size(700, 560)))
  $bmp.Save("$outDir\06-tray-menu-open.png", [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  [TrayV]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero)
  [TrayV]::keybd_event(0x1B, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 600
  $menusAfter = [TrayV]::FindVisible('#32768').Count
  Write-Output (@{ found = $true; cx = $cx; cy = $cy; menuPopupCount = $menusOpen; menuTexts = @($menuTexts); popupCountAfterEsc = $menusAfter } | ConvertTo-Json -Compress)
}
if ($Step -eq 'dblclick') {
  $btn = Get-TrayBtnVisible
  if (-not $btn) { Write-Output '{"found":false}'; exit 0 }
  $r = $btn.Current.BoundingRectangle
  $cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
  [TrayV]::SetCursorPos($cx, $cy) | Out-Null
  Start-Sleep -Milliseconds 60
  [TrayV]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); [TrayV]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 90
  [TrayV]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); [TrayV]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 800
  Write-Output (@{ found = $true; cx = $cx; cy = $cy } | ConvertTo-Json -Compress)
}
