// One process per Bridge. Only registered shortcuts start a session. No clipboard or keyboard hook.
using System;
using System.Drawing;
using System.Text;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Threading;
using Timer = System.Windows.Forms.Timer;

sealed class Dictation : Form {
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint n, Input[] input, int size);
    [StructLayout(LayoutKind.Sequential)]
    struct Input {
        public uint type;
        public Keyboard data;
        // INPUT's union must be large enough for MOUSEINPUT on x86 and x64.
        public long padding;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Keyboard {
        public ushort key, scan;
        public uint flags, time;
        public IntPtr extra;
    }

    delegate IntPtr MouseProc(int code, IntPtr msg, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, MouseProc proc, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr msg, IntPtr data);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
    MouseProc callback;
    IntPtr hook, target;
    int buttons, blocked, keys;
    bool chord, finishing;
    AutomationElement field;
    readonly Timer hide = new Timer { Interval = 3000 };
    readonly Timer watch = new Timer { Interval = 250 };
    string pending = "", ending;

    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get { var p = base.CreateParams; p.ExStyle |= 0x08000080; return p; }
    }
    Dictation() {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        BackColor = Color.FromArgb(18, 42, 46);
        ForeColor = Color.White;
        Font = new Font("Segoe UI", 10, FontStyle.Bold);
        Controls.Add(new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter });
        hide.Tick += delegate { hide.Stop(); Hide(); };
        watch.Tick += delegate {
            if (!SameField()) Cancel("Focus changed - dictation stopped");
            else {
                Flush();
                if (target != IntPtr.Zero && ending != null && pending == "") End(ending);
            }
        };
        callback = Mouse;
    }
    void Banner(string text) {
        hide.Stop();
        Controls[0].Text = text;
        var area = Screen.FromHandle(target == IntPtr.Zero ? GetForegroundWindow() : target).WorkingArea;
        Width = Math.Min(area.Width, TextRenderer.MeasureText(text, Font).Width + 46);
        Height = Font.Height + 24;
        Location = new Point(area.Left + (area.Width - Width)/2, area.Bottom - Height - 30);
        Show();
        if (target == IntPtr.Zero) hide.Start();
    }

    // Allow ordinary clicks immediately. Swallow the second button of a chord and its release.
    IntPtr Mouse(int code, IntPtr msg, IntPtr data) {
        int m = msg.ToInt32();
        if (code >= 0 && (m == 513 || m == 514 || m == 516 || m == 517)) {
            int bit = m < 516 ? 1 : 2;
            bool down = m == 513 || m == 516;
            if (down) {
                buttons |= bit;
                if (!chord && buttons == 3) {
                    chord = true;
                    blocked = bit;
                    BeginInvoke(new Action(Toggle));
                }
            } else {
                buttons &= ~bit;
                if (buttons == 0) chord = false;
            }
            if (blocked == bit) {
                if (!down) blocked = 0;
                return new IntPtr(1);
            }
        }
        return CallNextHookEx(hook, code, msg, data);
    }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x312) { BeginInvoke(new Action(Toggle)); return; }
        base.WndProc(ref m);
    }
    void ClearKeys() {
        while (keys > 0) UnregisterHotKey(Handle, keys--);
        if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
        hook = IntPtr.Zero;
        buttons = blocked = 0;
        chord = false;
    }
    void Configure(string spec) {
        ClearKeys();
        string failed = "";
        foreach (string item in spec.Split(',')) {
            if (item == "") continue;
            if (item == "mouse") {
                hook = SetWindowsHookEx(14, callback, GetModuleHandle(null), 0);
                if (hook == IntPtr.Zero) failed += ",mouse";
            } else {
                var pair = item.Split(':');
                if (RegisterHotKey(Handle, keys + 1, uint.Parse(pair[0]) | 0x4000, uint.Parse(pair[1]))) keys++;
                else failed += "," + item;
            }
        }
        Console.WriteLine("config" + failed);
    }

    bool SameField() {
        try {
            if (target != GetForegroundWindow()) return false;
            var current = AutomationElement.FocusedElement;
            return current != null && !current.Current.IsPassword && Automation.Compare(field, current);
        } catch { return false; }
    }
    void Toggle() {
        if (target != IntPtr.Zero) {
            if (!finishing) {
                finishing = true;
                Banner("Finishing dictation...");
                Console.WriteLine("stop");
            }
            return;
        }
        target = GetForegroundWindow();
        try { field = AutomationElement.FocusedElement; } catch { field = null; }
        if (target == IntPtr.Zero || field == null || !SameField()) {
            End("Select a text field outside a password box");
            return;
        }
        Banner("Starting dictation...");
        watch.Start();
        Console.WriteLine("start");
    }
    void End(string message) {
        watch.Stop();
        target = IntPtr.Zero;
        field = null;
        ending = null;
        pending = "";
        finishing = false;
        Banner(message);
        Console.WriteLine("idle");
    }
    void Cancel(string message) {
        End(message);
        Console.WriteLine("cancel");
    }
    void Flush() {
        if (pending.Length == 0) return;
        foreach (int key in new int[] {16,17,18,91,92}) if (GetAsyncKeyState(key) < 0) return;
        if (!SameField()) { Cancel("Focus changed - dictation stopped"); return; }
        var events = new Input[pending.Length * 2];
        for (int i=0; i<pending.Length; i++) {
            events[2*i] = new Input { type=1, data=new Keyboard { scan=pending[i], flags=4 } };
            events[2*i+1] = new Input { type=1, data=new Keyboard { scan=pending[i], flags=6 } };
        }
        pending = "";
        if (SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Input))) != events.Length)
            Cancel("Windows blocked typing - see Live voice");
    }
    void Command(string line) {
        if (line.StartsWith("keys ")) Configure(line.Substring(5));
        else if (target != IntPtr.Zero) {
            if (line == "listening" && !finishing) Banner("Mic on   |   Use your shortcut to stop");
            if (line == "closing") { finishing = true; Banner("Finishing dictation..."); }
            if (line.StartsWith("type ")) {
                pending += Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(5)));
                Flush();
            }
            if (line.StartsWith("end ")) {
                Flush();
                if (target != IntPtr.Zero) {
                    if (pending == "") End(line.Substring(4));
                    else ending = line.Substring(4);
                }
            }
        }
    }

    [STAThread] static void Main() {
        // PowerShell may prefix redirected input with a BOM. Electron writes plain UTF-8.
        Console.SetIn(new System.IO.StreamReader(Console.OpenStandardInput(), Encoding.UTF8, true));
        Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
        Application.EnableVisualStyles();
        using (var app = new Dictation()) {
            var handle = app.Handle;
            Console.WriteLine("ready");
            var reader = new Thread(delegate() {
                string line;
                while ((line = Console.ReadLine()) != null) app.BeginInvoke(new Action<string>(app.Command), line);
                app.BeginInvoke(new Action(Application.Exit));
            });
            reader.IsBackground = true;
            reader.Start();
            Application.Run();
            app.ClearKeys();
        }
    }
}
