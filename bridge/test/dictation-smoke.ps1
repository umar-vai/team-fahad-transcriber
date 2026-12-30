# Run only on the dedicated Windows build desktop, with synthetic text and no microphone.
param([string]$Exe)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class VoiceTest {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern void keybd_event(byte key,byte scan,uint flags,IntPtr extra);
    public static void Shortcut() {
        foreach (byte key in new byte[]{17,16,119}) keybd_event(key,0,0,IntPtr.Zero);
        foreach (byte key in new byte[]{119,16,17}) keybd_event(key,0,2,IntPtr.Zero);
    }
    [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,IntPtr extra);
}
"@
$form = New-Object Windows.Forms.Form
$form.TopMost = $true
$field = New-Object Windows.Forms.TextBox
$other = New-Object Windows.Forms.TextBox
$other.Top = 60
$form.Controls.AddRange(@($field, $other))
$p = New-Object Diagnostics.Process
$p.StartInfo.FileName = $Exe
$p.StartInfo.UseShellExecute = $false
$p.StartInfo.RedirectStandardInput = $true
$p.StartInfo.RedirectStandardOutput = $true
function Wait-VoiceTest([scriptblock]$check) {
    for ($i=0; $i -lt 200; $i++) {
        [Windows.Forms.Application]::DoEvents()
        if (& $check) { return }
        Start-Sleep -Milliseconds 50
    }
    throw "Dictation test timed out: $check"
}
function Expect-VoiceLine([string]$expected) {
    Write-Host "Waiting for $expected"
    $line = $p.StandardOutput.ReadLineAsync()
    Wait-VoiceTest { $line.IsCompleted }
    if ($line.Result -ne $expected) { throw "Expected $expected but got $($line.Result)" }
}
try {
    [void]$p.Start()
    Expect-VoiceLine "ready"
    $p.StandardInput.WriteLine("keys 6:119,mouse")
    Expect-VoiceLine "config"
    $form.Show()
    $form.Activate()
    [void]$field.Focus()
    Wait-VoiceTest { $field.Focused -and [VoiceTest]::GetForegroundWindow() -eq $form.Handle }
    [VoiceTest]::Shortcut()
    Expect-VoiceLine "start"
    $p.StandardInput.WriteLine("listening")
    $sample = "Test " + [char]0x0986 + [char]0x09AE + [char]0x09BF
    $p.StandardInput.WriteLine("type " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($sample)))
    Wait-VoiceTest { $field.Text -eq $sample }
    Write-Host "Unicode text inserted"
    [Windows.Forms.Cursor]::Position = $field.PointToScreen((New-Object Drawing.Point(10,10)))
    foreach ($flag in 2,8,16,4) { [VoiceTest]::mouse_event($flag,0,0,0,[IntPtr]::Zero) }
    Expect-VoiceLine "stop"
    $p.StandardInput.WriteLine("end Dictation off")
    Expect-VoiceLine "idle"
    [VoiceTest]::Shortcut()
    Expect-VoiceLine "start"
    [void]$other.Focus()
    Expect-VoiceLine "idle"
    Expect-VoiceLine "cancel"
    Write-Host "Keyboard, Unicode typing, mouse toggle and focus cancellation passed."
} finally {
    $p.StandardInput.Close()
    if (!$p.WaitForExit(3000)) { $p.Kill() }
    $form.Dispose()
}
