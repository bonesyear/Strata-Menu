import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const demoDir = path.join(root, 'demo-library');

if (fs.existsSync(demoDir)) {
  fs.rmSync(demoDir, { recursive: true, force: true });
}
fs.mkdirSync(demoDir, { recursive: true });

const minimalPdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R >> endobj
4 0 obj << /Length 44 >> stream
BT /F1 14 Tf 40 70 Td (Strata Demo PDF) Tj ET
endstream endobj
xref
0 5
0000000000 65535 f 
trailer << /Size 5 /Root 1 0 R >>
startxref
260
%%EOF`;

// Payload as JSON so Chinese paths are never affected by console encoding.
const payload = {
  demoDir,
  minimalPdf,
  system32: process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32',
};

const ps = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$p = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(payload)).toString('base64')}')))
$dir = $p.demoDir
$ws = New-Object -ComObject WScript.Shell

function New-Shortcut([string]$lnkPath, [string]$target, [string]$desc) {
  $s = $ws.CreateShortcut($lnkPath)
  $s.TargetPath = $target
  $s.WorkingDirectory = [System.IO.Path]::GetDirectoryName($target)
  $s.Description = $desc
  $s.Save()
}

# Collect real installed .lnk targets from Start Menu (prefer real existing exe targets)
$startDirs = @(
  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs')
) | Where-Object { Test-Path $_ }

$candidates = @()
foreach ($sd in $startDirs) {
  Get-ChildItem -Path $sd -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
    $t = $ws.CreateShortcut($_.FullName).TargetPath
    if ($t -and $t -match '^[A-Za-z]:\\\\' -and $t.EndsWith('.exe') -and (Test-Path $t)) {
      $candidates += [pscustomobject]@{ Name = [IO.Path]::GetFileNameWithoutExtension($_.Name); Target = $t; Src = $_.FullName }
    }
  }
}
$candidates = $candidates | Sort-Object Name -Unique

# Pick diverse well-known apps first, then fill from candidates
$wanted = @('Edge', 'Notepad', '记事本', 'Visual Studio Code', 'Code', 'Terminal', '终端', 'Explorer', '资源管理器', 'Obsidian', 'WeChat', '微信', 'Chrome', 'Calculator', '计算器')
$picked = @()
foreach ($w in $wanted) {
  $m = $candidates | Where-Object { $_.Name -like "*$w*" } | Select-Object -First 1
  if ($m -and -not ($picked | Where-Object { $_.Target -eq $m.Target })) { $picked += $m }
}
foreach ($c in $candidates) {
  if ($picked.Count -ge 12) { break }
  if (-not ($picked | Where-Object { $_.Target -eq $c.Target })) { $picked += $c }
}
# Fallback anchors that always exist on Windows 10/11
foreach ($fb in @(@('文件资源管理器', (Join-Path $env:WINDIR 'explorer.exe')), @('记事本', (Join-Path $p.system32 'notepad.exe')))) {
  if ($picked.Count -ge 4) { break }
  if (Test-Path $fb[1]) { $picked += [pscustomobject]@{ Name = $fb[0]; Target = $fb[1]; Src = '' } }
}
if ($picked.Count -eq 0) {
  $picked += [pscustomobject]@{ Name = 'Notepad'; Target = (Join-Path $p.system32 'notepad.exe'); Src = '' }
}

function Pick([int]$i) { return $picked[$i % $picked.Count] }

# 1) _常用: real shortcuts + one subfolder that MUST be ignored
$common = Join-Path $dir '_常用'
New-Item -ItemType Directory -Force -Path $common | Out-Null
0..3 | ForEach-Object { $c = Pick $_; New-Shortcut (Join-Path $common ($c.Name + '.lnk')) $c.Target '常用项' }
New-Item -ItemType Directory -Force -Path (Join-Path $common '误放子目录') | Out-Null
$cm = Pick 4
New-Shortcut (Join-Path $common '误放子目录\\不应出现的链接.lnk') $cm.Target '应被忽略'
Set-Content -Path (Join-Path $common '常用说明.txt') -Value '位于 _常用 的非快捷方式文件也进入图标轨' -Encoding UTF8

# 2) L1 -> L2 -> L3 -> L4 -> L5 (5th level must never be scanned/shown/searched)
$d1 = Join-Path $dir '01-设计资源'
New-Item -ItemType Directory -Force -Path (Join-Path $d1 '矢量绘图') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $d1 '界面原型') | Out-Null
$sd2 = Join-Path $d1 '矢量绘图'
$s2 = Pick 5; New-Shortcut (Join-Path $sd2 ($s2.Name + '.lnk')) $s2.Target '2级快捷方式'
Set-Content -Path (Join-Path $sd2 '画笔与色板说明.txt') -Value 'level 2 file' -Encoding UTF8

$d3 = Join-Path $sd2 '组件规范'
New-Item -ItemType Directory -Force -Path (Join-Path $d3 '图标网格') | Out-Null
Set-Content -Path (Join-Path $d3 '间距规范.pdf') -Value $p.minimalPdf -Encoding ASCII
$d4 = Join-Path $d3 '图标网格'
$s4 = Pick 6; New-Shortcut (Join-Path $d4 ($s4.Name + '.lnk')) $s4.Target '4级目录内文件'
Set-Content -Path (Join-Path $d4 '4级说明文件.txt') -Value 'level 4 file (第4级目录内的文件)' -Encoding UTF8
$d5 = Join-Path $d4 '第五层隐藏分支'
New-Item -ItemType Directory -Force -Path (Join-Path $d5 '第六层更深') | Out-Null
$s5 = Pick 7; New-Shortcut (Join-Path $d5 '第五层绝密工具名.lnk') $s5.Target '不应被索引'
Set-Content -Path (Join-Path $d5 'level5_secret.txt') -Value 'MUST NOT APPEAR' -Encoding UTF8
Set-Content -Path (Join-Path $d5 '第六层更深\\level6_secret.txt') -Value 'MUST NOT APPEAR' -Encoding UTF8

$s1b = Pick 8; New-Shortcut (Join-Path $d1 ($s1b.Name + '.lnk')) $s1b.Target '1级目录里的散文件'

# 3) Office / docs L1 with numbered names to verify natural sort (2 before 10)
$d2 = Join-Path $dir '02-办公文档'
New-Item -ItemType Directory -Force -Path (Join-Path $d2 '项目2') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $d2 '项目10') | Out-Null
Set-Content -Path (Join-Path $d2 '10-汇总报告.pdf') -Value $p.minimalPdf -Encoding ASCII
Set-Content -Path (Join-Path $d2 '2-会议纪要.txt') -Value '2 before 10 natural sort' -Encoding UTF8
Set-Content -Path (Join-Path $d2 '季度预算.xlsx') -Value 'demo placeholder content' -Encoding UTF8
Set-Content -Path (Join-Path $d2 '项目2\\需求清单.docx') -Value 'docx demo' -Encoding UTF8
$s2b = Pick 2; New-Shortcut (Join-Path $d2 ($s2b.Name + '.lnk')) $s2b.Target '办公常用'

# 4) Maintenance L1 with non-lnk executables (.bat/.cmd/.exe) and a broken .lnk
$d3root = Join-Path $dir '03-维护工具'
New-Item -ItemType Directory -Force -Path $d3root | Out-Null
Set-Content -Path (Join-Path $d3root '网络状态自检.bat') -Value ([string]::Join([char]13+[char]10, @('@echo off', 'echo Strata demo bat OK', 'exit'))) -Encoding ASCII
Set-Content -Path (Join-Path $d3root '系统信息打印.cmd') -Value ([string]::Join([char]13+[char]10, @('@echo off', 'ver', 'exit'))) -Encoding ASCII
New-Shortcut (Join-Path $d3root '失效的旧版工具.lnk') 'C:\\__StrataDemo_Missing__\\ghost-tool-999.exe' 'broken lnk target'
New-Shortcut (Join-Path $d3root '10-自然排序测试.lnk') (Pick 3).Target 'sort 10'
New-Shortcut (Join-Path $d3root '2-自然排序测试.lnk') (Pick 1).Target 'sort 2'
$s3c = Pick 0; New-Shortcut (Join-Path $d3root ($s3c.Name + '-副本.lnk')) $s3c.Target 'copy'

# Copy a real small exe to test non-lnk .exe icon and admin-run menu
$exeSrc = Join-Path $p.system32 'whoami.exe'
if (Test-Path $exeSrc) { Copy-Item $exeSrc (Join-Path $d3root '身份查看.exe') -Force }

# 5) Deep root folder with enough items to test scrolling
$dLong = Join-Path $dir '09-长列表面板测试'
New-Item -ItemType Directory -Force -Path $dLong | Out-Null
1..34 | ForEach-Object { Set-Content -Path (Join-Path $dLong ('条目 {0:D2}.txt' -f $_)) -Value "item $_" -Encoding UTF8 }

# 6) Root loose items + hidden/system/desktop.ini/Thumbs.db that must be filtered
$sRoot = Pick 0
New-Shortcut (Join-Path $dir ($sRoot.Name + '.lnk')) $sRoot.Target '根目录散放快捷方式'
New-Shortcut (Join-Path $dir '根目录失效链接.lnk') 'D:\\Strata_NoSuchDrive\\missing.exe' 'broken root lnk'
Set-Content -Path (Join-Path $dir 'README-使用说明.txt') -Value 'Strata-Menu 独立演示库（仅用于验收测试）' -Encoding UTF8
Set-Content -Path (Join-Path $dir '启动自检.bat') -Value ([string]::Join([char]13+[char]10, @('@echo off', 'echo root bat', 'exit'))) -Encoding ASCII
Set-Content -Path (Join-Path $dir 'desktop.ini') -Value '[.ShellClassInfo]' -Encoding ASCII
Set-Content -Path (Join-Path $dir 'Thumbs.db') -Value 'x' -Encoding ASCII
$hiddenFile = Join-Path $dir '隐藏不应显示.txt'
Set-Content -Path $hiddenFile -Value 'hidden' -Encoding UTF8
& attrib.exe +h $hiddenFile | Out-Null
$hiddenDir = Join-Path $dir '隐藏目录不应显示'
New-Item -ItemType Directory -Force -Path $hiddenDir | Out-Null
& attrib.exe +h $hiddenDir | Out-Null

# Remove desktop.ini Thumbs.db from subdirs if any (none created)
Write-Output (ConvertTo-Json @{ ok = $true; root = $dir; realApps = ($picked | ForEach-Object { $_.Name + ' -> ' + $_.Target }) } -Depth 4)
`;

const b64 = Buffer.from(ps, 'utf16le').toString('base64');
const out = execFileSync('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64,
], { encoding: 'utf8', timeout: 120000 }).trim();

console.log(out);
console.log('Demo library at:', demoDir);
