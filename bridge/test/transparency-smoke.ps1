# Windows build desktop only. Verify the final composited pixels, not a screenshot
# of Chromium's own surface. Only the test form is placed behind the Bridge.
param([int]$ProcessId, [string]$BaseUrl = "http://127.0.0.1:47821")
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WindowTest {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left, top, right, bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect rect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x,int y,int w,int height,uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(System.Drawing.Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, int flag);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern int GetPixel(IntPtr dc, int x, int y);
  public static int Read(IntPtr expected, int x, int y) {
    if (GetAncestor(WindowFromPoint(new System.Drawing.Point(x,y)), 2) != expected)
      throw new Exception("Test window was obscured");
    var dc = GetDC(IntPtr.Zero);
    int rgb = GetPixel(dc, x, y);
    ReleaseDC(IntPtr.Zero, dc);
    if (rgb == -1) throw new Exception("No test desktop");
    return ((rgb & 255) + ((rgb >> 8) & 255) + ((rgb >> 16) & 255)) / 3;
  }
}
"@
function Wait-ForPaint {
  for ($i=0; $i -lt 12; $i++) {
    [Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 40
  }
}
function Set-TestGlass($patch) {
  $json = $patch | ConvertTo-Json -Compress
  $null = Invoke-RestMethod "$BaseUrl/api/glass" -Method Post -Headers @{'x-bridge'='1'} -ContentType 'application/json' -Body $json
  Wait-ForPaint
}
function Read-TestPoints($color) {
  $underlay.BackColor = $color
  $underlay.Refresh()
  Wait-ForPaint
  # Open space above the connect card, both sides, and near the bottom.
  foreach ($y in 0.085,0.53,0.91) {
    foreach ($x in 0.05,0.95) {
      [WindowTest]::Read($hwnd, [int]($rect.left + $width * $x), [int]($rect.top + $height * $y))
    }
  }
  [WindowTest]::Read($hwnd, [int]($rect.left + $width * 0.5), [int]($rect.top + $height * 0.085))
  # A strip of clear padding inside the connect card.
  [WindowTest]::Read($hwnd, [int]($rect.left + $width * 0.125), [int]($rect.top + $height * 0.53))
}
function Test-ThroughWindow([int]$expected) {
  # The renderer polls for external settings changes every two seconds.
  Start-Sleep -Milliseconds 2250
  $black = @(Read-TestPoints ([Drawing.Color]::Black))
  $white = @(Read-TestPoints ([Drawing.Color]::White))
  Write-Host "Black: $black / White: $white"
  $measured = 0..7 | ForEach-Object { [Math]::Round(($white[$_] - $black[$_]) * 100 / 255) }
  Write-Host "Through-window transparency (expected $expected percent): $measured"
  for ($i=0; $i -lt $measured.Length; $i++) {
    # The glass panel has an additional tint between the two extremes.
    $tolerance = if ($i -eq 7 -and $expected -eq 65) { 36 } else { 5 }
    if ([Math]::Abs($expected - $measured[$i]) -gt $tolerance) { throw "Unexpected transparency at sample $i" }
  }
}
$oldDpi = [WindowTest]::SetThreadDpiAwarenessContext([IntPtr](-4))
$underlay = New-Object Windows.Forms.Form
$underlay.FormBorderStyle = 'None'
$underlay.ShowInTaskbar = $false
try {
  $hwnd = (Get-Process -Id $ProcessId).MainWindowHandle
  if (!$hwnd.ToInt64()) { throw "Bridge has no visible window" }
  $rect = New-Object WindowTest+Rect
  [void][WindowTest]::SetWindowPos($hwnd, [IntPtr]::Zero, 0,0,800,580, 20)
  Wait-ForPaint
  [void][WindowTest]::GetWindowRect($hwnd, [ref]$rect)
  $width = $rect.right - $rect.left
  $height = $rect.bottom - $rect.top
  Write-Host "Test window $hwnd at $($rect.left) $($rect.top), size $width x $height"
  $underlay.TopMost = $true
  $underlay.Show()
  [void][WindowTest]::SetWindowPos($hwnd, [IntPtr](-1), 0,0,0,0, 19)
  [void][WindowTest]::SetWindowPos($underlay.Handle, $hwnd, $rect.left, $rect.top, $width, $height, 16)
  Set-TestGlass @{enabled=$true}
  Test-ThroughWindow 65
  Set-TestGlass @{transparency=100}
  Test-ThroughWindow 100
  Set-TestGlass @{places=@{window=$false}}
  Test-ThroughWindow 0
} finally {
  if ($hwnd) { [void][WindowTest]::SetWindowPos($hwnd, [IntPtr](-2), 0,0,0,0, 19) }
  $underlay.Dispose()
  [void][WindowTest]::SetThreadDpiAwarenessContext($oldDpi)
  Set-TestGlass @{enabled=$false;transparency=65;places=@{window=$true}}
}
