# Tests the real mic island on a real Windows screen (run by .github/workflows/bridge-windows.yml):
#   it is a notch at the top middle, stays visible and on top whatever happens, can be dragged and reset, and quits.
param([string]$Exe, [string]$Shots = $env:RUNNER_TEMP)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @"
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class W {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int t, uint f);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, IntPtr e);
  public static IntPtr At(int x, int y) { POINT p; p.X = x; p.Y = y; return WindowFromPoint(p); }
  public static ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();
  public static void Listen(Process p) {
    p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Lines.Enqueue(e.Data); };
    p.BeginOutputReadLine();
  }
}
"@
function Rect { $r = New-Object W+RECT; [void][W]::GetWindowRect($script:h, [ref]$r); $r }
function Middle { $r = Rect; [int](($r.Left + $r.Right) / 2) }
function Said([string]$start) { [bool]([W]::Lines.ToArray() | Where-Object { $_.StartsWith($start) }) }
function Wait-For([string]$what, [scriptblock]$check, [int]$seconds = 8) {
  for ($i = 0; $i -lt $seconds * 10; $i++) {
    [System.Windows.Forms.Application]::DoEvents()
    if (& $check) { Write-Host "ok  $what"; return }
    Start-Sleep -Milliseconds 100
  }
  $r = Rect
  Write-Host "Window at $($r.Left),$($r.Top) to $($r.Right),$($r.Bottom); said:"
  [W]::Lines.ToArray() | ForEach-Object { Write-Host "  $_" }
  throw "Failed: $what"
}
function Shot([string]$name) {
  $r = Rect
  $bmp = New-Object System.Drawing.Bitmap 420, 90
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen([Math]::Max(0, (Middle) - 210), [Math]::Max(0, $r.Top - 20), 0, 0, $bmp.Size)
  $bmp.Save((Join-Path $Shots "island-$name.png")); $g.Dispose(); $bmp.Dispose()
  Write-Host "PICTURE $name $([Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $Shots "island-$name.png"))))"
}
function Drag($fromX, $fromY, $toX, $toY) {
  [void][W]::SetCursorPos($fromX, $fromY); Start-Sleep -Milliseconds 150
  [W]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 100
  for ($i = 1; $i -le 12; $i++) { [void][W]::SetCursorPos($fromX + ($toX - $fromX) * $i / 12, $fromY + ($toY - $fromY) * $i / 12); Start-Sleep -Milliseconds 30 }
  [W]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 300
}

$psi = New-Object System.Diagnostics.ProcessStartInfo $Exe, "--temp `"$Shots`""
$psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true
$p = [System.Diagnostics.Process]::Start($psi)
$cover = $null
$h = [IntPtr]::Zero
try {
  [W]::Listen($p)
  Wait-For "it starts" { Said "ready" } 20
  Wait-For "its window is there" { $script:h = [W]::FindWindow([NullString]::Value, "TEAMCRIBER mic"); $script:h -ne [IntPtr]::Zero }
  $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $mid = [int]($screen.Width / 2)
  Write-Host "Screen $($screen.Width)x$($screen.Height)"
  $atTop = { $r = Rect; $r.Top -eq 0 -and [Math]::Abs((Middle) - $mid) -le 1 -and [W]::IsWindowVisible($script:h) -and [W]::At($mid, 12) -eq $script:h }
  Wait-For "a notch at the top middle, on top" $atTop

  # A plain background for the pictures that is itself always on top: the island must still be above it.
  $cover = New-Object System.Windows.Forms.Form
  $cover.FormBorderStyle = "None"; $cover.StartPosition = "Manual"; $cover.Bounds = $screen
  $cover.BackColor = [System.Drawing.Color]::FromArgb(120, 170, 210); $cover.TopMost = $true; $cover.Show()
  Wait-For "above another window that is always on top" $atTop
  Start-Sleep -Milliseconds 400
  Shot "notch"

  [void][W]::ShowWindow($h, 0); Wait-For "comes back after being hidden" $atTop
  [void][W]::ShowWindow($h, 6); Wait-For "comes back after being minimized" $atTop
  [void][W]::SetWindowPos($h, [IntPtr]1, 5000, 5000, 0, 0, 0x11); Wait-For "comes back after being pushed off the screen" $atTop
  [void][W]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero); Start-Sleep -Milliseconds 500
  Wait-For "stays when something asks it to close" $atTop

  Drag $mid 12 200 400
  Wait-For "can be dragged anywhere" { $r = Rect; [Math]::Abs((Middle) - 200) -le 2 -and [Math]::Abs($r.Top - 388) -le 2 -and (Said "moved") }
  if (Said "state") { throw "Dragging must not count as a click." }
  Start-Sleep -Milliseconds 1500
  Wait-For "stays where it was put, on top" { $r = Rect; [Math]::Abs($r.Top - 388) -le 2 -and [W]::At(200, 400) -eq $script:h }
  Shot "pill"
  Drag 200 400 ($mid + 15) 14
  Wait-For "snaps back into the notch" $atTop
  Drag $mid 12 300 500
  $p.StandardInput.WriteLine('{"cmd":"config","single":"toggle","double":"none","x":"0.5","y":"0","monitor":""}')
  Wait-For "goes back when the app says so" $atTop

  [void][W]::SetCursorPos($mid, 12); Start-Sleep -Milliseconds 100
  [W]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero); [W]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
  Wait-For "a click starts recording" { Said 'state {"state":"recording"' }
  [void][W]::SetCursorPos(10, 500); Start-Sleep -Milliseconds 1500
  Shot "recording"
  $p.StandardInput.WriteLine('{"cmd":"pause"}'); Start-Sleep -Milliseconds 1000
  Shot "paused"
  $p.StandardInput.WriteLine('{"cmd":"quit"}')
  if (-not $p.WaitForExit(15000)) { throw "It did not quit." }
  Wait-For "the recording is handed over before it quits" { Said "saved" }
  if ($p.ExitCode -ne 0) { throw "It ended with code $($p.ExitCode)." }
  if (Said 'log {"message":"Problem') { throw "It reported a problem: $([W]::Lines.ToArray() -join ' | ')" }
} finally {
  if ($cover) { $cover.Close() }
  if (-not $p.HasExited) { $p.Kill() }
}
