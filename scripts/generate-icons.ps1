Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$outDir = Join-Path $root "src-tauri\icons"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

# Rounded square badge background (#F4F7FB) with subtle border
$rect = New-Object System.Drawing.Rectangle(4, 4, 248, 248)
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 52
$path.AddArc($rect.X, $rect.Y, $r, $r, 180, 90)
$path.AddArc($rect.Right - $r, $rect.Y, $r, $r, 270, 90)
$path.AddArc($rect.Right - $r, $rect.Bottom - $r, $r, $r, 0, 90)
$path.AddArc($rect.X, $rect.Bottom - $r, $r, $r, 90, 90)
$path.CloseFigure()
$bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml("#F4F7FB"))
$g.FillPath($bgBrush, $path)
$pen = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml("#D4DCE8"), 2)
$g.DrawPath($pen, $path)

$rects = @(
  @(24, 40, 92, 27.2, "#1D4E89"),
  @(140, 65.6, 92, 27.2, "#1D4E89"),
  @(24, 92.8, 92, 27.2, "#33475E"),
  @(140, 118.4, 92, 27.2, "#33475E"),
  @(24, 145.6, 92, 27.2, "#5B6E83"),
  @(140, 171.2, 92, 27.2, "#5B6E83"),
  @(24, 198.4, 92, 27.2, "#93A2B3"),
  @(140, 198.4, 72, 27.2, "#93A2B3")
)
foreach ($rItem in $rects) {
  $brush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($rItem[4]))
  $g.FillRectangle($brush, [float]$rItem[0], [float]$rItem[1], [float]$rItem[2], [float]$rItem[3])
  $brush.Dispose()
}
$g.Dispose()

$pngPath = Join-Path $outDir "icon.png"
$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

# Wrap PNG bytes into a Vista+ PNG-compressed .ico entry (256x256)
$pngBytes = [System.IO.File]::ReadAllBytes($pngPath)
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]1)
$bw.Write([Byte]0)
$bw.Write([Byte]0)
$bw.Write([Byte]0)
$bw.Write([Byte]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]32)
$bw.Write([UInt32]$pngBytes.Length)
$bw.Write([UInt32]22)
$bw.Write($pngBytes)
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $outDir "icon.ico"), $ms.ToArray())
$bw.Dispose(); $ms.Dispose()
Write-Output "Generated icon.png ($($pngBytes.Length) bytes) and icon.ico"
