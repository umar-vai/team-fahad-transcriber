// TEAMCRIBER mic island: a black notch at the top middle of the screen (like the one on an iPhone) that records the
// microphone and the computer's own sound. It can be dragged anywhere: along the top edge it is a notch, everywhere
// else a rounded pill. It always stays above every other window. Started and controlled by the Bridge app (bridge/src/recorder.js) through standard input
// (one JSON command per line) and standard output (one "<event> <json>" line per event).
//
// Written for the C# 5 compiler that ships with .NET Framework 4 (csc.exe), so it builds on any Windows PC:
//   csc /target:winexe /out:TeamcriberIsland.exe /lib:<Framework64>\v4.0.30319\WPF
//       /r:PresentationFramework.dll /r:PresentationCore.dll /r:WindowsBase.dll /r:System.Xaml.dll Island.cs
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using System.Windows.Threading;

[assembly: System.Reflection.AssemblyTitle("TEAMCRIBER mic island")]
[assembly: System.Reflection.AssemblyProduct("TEAMCRIBER Bridge")]

namespace Teamcriber
{
    // ------------------------------------------------------------------ WASAPI (Core Audio) through COM

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumeratorComObject { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        void EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        void GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        void Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object anInterface);
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        void Initialize(int shareMode, int streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
        void GetBufferSize(out uint frames);
        void GetStreamLatency(out long latency);
        void GetCurrentPadding(out uint padding);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
        void GetMixFormat(out IntPtr format);
        void GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        void Start();
        void Stop();
        void Reset();
        void SetEventHandle(IntPtr handle);
        void GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out int frames, out int flags, out long devicePosition, out long qpcPosition);
        [PreserveSig] int ReleaseBuffer(int frames);
        [PreserveSig] int GetNextPacketSize(out int frames);
    }

    /// <summary>Time spent recording (not counting pauses), shared by both streams to keep them in step.</summary>
    class RecordingClock
    {
        readonly Stopwatch watch = new Stopwatch();
        readonly object gate = new object();
        public bool Running { get { lock (gate) return watch.IsRunning; } }
        public void Start() { lock (gate) watch.Start(); }
        public void Pause() { lock (gate) watch.Stop(); }
        public double Seconds { get { lock (gate) return watch.Elapsed.TotalSeconds; } }
    }

    /// <summary>
    /// One stream: the default microphone, or the computer's sound (loopback of the default speakers). Writes the raw
    /// samples in the device's own format to a file; the Bridge app mixes the two files with ffmpeg afterwards.
    /// While nothing plays, loopback delivers no data at all, so silence is written to keep it in step with the mic.
    /// </summary>
    class Capture
    {
        static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
        static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
        static readonly Guid FloatSubtype = new Guid("00000003-0000-0010-8000-00aa00389b71");
        const int AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
        const int AUDCLNT_BUFFERFLAGS_SILENT = 0x2;

        public readonly bool Loopback;
        public readonly string FilePath;
        public string Format = "";
        public int Rate;
        public int Channels;
        public long Bytes;
        public string Error;
        volatile float level;
        public float Level { get { return level; } }

        readonly RecordingClock clock;
        volatile bool running = true;
        Thread thread;
        long framesWritten;
        int blockAlign;

        public Capture(bool loopback, string path, RecordingClock clock)
        {
            Loopback = loopback;
            FilePath = path;
            this.clock = clock;
        }

        public void Start()
        {
            thread = new Thread(Run);
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        public void Stop()
        {
            running = false;
            if (thread != null) thread.Join(3000);
        }

        void Run()
        {
            IAudioClient client = null;
            FileStream file = null;
            try
            {
                file = new FileStream(FilePath, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 16);
                IMMDeviceEnumerator devices = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                IMMDevice device;
                devices.GetDefaultAudioEndpoint(Loopback ? 0 : 1, 0, out device);
                object o;
                Guid iid = IID_IAudioClient;
                device.Activate(ref iid, 23, IntPtr.Zero, out o);
                client = (IAudioClient)o;
                IntPtr format;
                client.GetMixFormat(out format);
                int tag = (ushort)Marshal.ReadInt16(format, 0);
                Channels = (ushort)Marshal.ReadInt16(format, 2);
                Rate = Marshal.ReadInt32(format, 4);
                blockAlign = (ushort)Marshal.ReadInt16(format, 12);
                int bits = (ushort)Marshal.ReadInt16(format, 14);
                bool isFloat = tag == 3;
                if (tag == 0xFFFE)
                {
                    byte[] guid = new byte[16];
                    Marshal.Copy(new IntPtr(format.ToInt64() + 24), guid, 0, 16);
                    isFloat = new Guid(guid) == FloatSubtype;
                }
                Format = isFloat ? "f32le" : bits == 16 ? "s16le" : bits == 24 ? "s24le" : "s32le";
                client.Initialize(0, Loopback ? AUDCLNT_STREAMFLAGS_LOOPBACK : 0, 10000000, 0, format, IntPtr.Zero);
                Marshal.FreeCoTaskMem(format);
                object co;
                Guid cid = IID_IAudioCaptureClient;
                client.GetService(ref cid, out co);
                IAudioCaptureClient capture = (IAudioCaptureClient)co;
                client.Start();
                byte[] buffer = new byte[Rate * blockAlign];
                byte[] silence = new byte[Rate / 10 * blockAlign];
                while (running)
                {
                    Thread.Sleep(10);
                    int packet;
                    capture.GetNextPacketSize(out packet);
                    bool got = false;
                    while (packet > 0 && running)
                    {
                        IntPtr data; int frames; int flags; long p1; long p2;
                        if (capture.GetBuffer(out data, out frames, out flags, out p1, out p2) < 0) break;
                        int bytes = frames * blockAlign;
                        if (bytes > buffer.Length) buffer = new byte[bytes];
                        if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0) Array.Clear(buffer, 0, bytes);
                        else Marshal.Copy(data, buffer, 0, bytes);
                        capture.ReleaseBuffer(frames);
                        Measure(buffer, bytes, isFloat, bits);
                        got = true;
                        if (clock.Running)
                        {
                            file.Write(buffer, 0, bytes);
                            framesWritten += frames;
                            Bytes += bytes;
                        }
                        capture.GetNextPacketSize(out packet);
                    }
                    if (!got) level *= 0.85f;
                    if (clock.Running)
                    {
                        // Keep this stream as long as the recording: fill gaps (nothing playing) with silence.
                        long expected = (long)(clock.Seconds * Rate);
                        long behind = expected - framesWritten;
                        if (behind > Rate / 5)
                        {
                            long fill = behind - Rate / 20;
                            while (fill > 0)
                            {
                                int n = (int)Math.Min(fill, silence.Length / blockAlign);
                                file.Write(silence, 0, n * blockAlign);
                                framesWritten += n;
                                Bytes += n * blockAlign;
                                fill -= n;
                            }
                        }
                    }
                }
                client.Stop();
            }
            catch (Exception ex)
            {
                Error = (Loopback ? "Computer sound: " : "Microphone: ") + ex.Message;
            }
            finally
            {
                if (file != null) { try { file.Flush(); file.Dispose(); } catch { } }
                if (client != null) { try { Marshal.ReleaseComObject(client); } catch { } }
            }
        }

        /// <summary>Peak level of this packet (0..1), for the animation.</summary>
        void Measure(byte[] data, int bytes, bool isFloat, int bits)
        {
            float peak = 0;
            int step = Math.Max(blockAlign, (bytes / 400) / blockAlign * blockAlign);
            for (int i = 0; i + 4 <= bytes; i += step)
            {
                float v;
                if (isFloat) v = Math.Abs(BitConverter.ToSingle(data, i));
                else if (bits == 16) v = Math.Abs(BitConverter.ToInt16(data, i) / 32768f);
                else v = Math.Abs(BitConverter.ToInt32(data, i) / 2147483648f);
                if (v > peak) peak = v;
            }
            level = Math.Max(level * 0.8f, Math.Min(1f, peak));
        }
    }

    /// <summary>One recording: both streams and the clock.</summary>
    class Session
    {
        public readonly RecordingClock Clock = new RecordingClock();
        public readonly Capture Mic;
        public readonly Capture Loop;
        public readonly long StartedAt;

        public Session(string folder)
        {
            StartedAt = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            string stamp = StartedAt.ToString(CultureInfo.InvariantCulture);
            Mic = new Capture(false, System.IO.Path.Combine(folder, "mic-" + stamp + ".raw"), Clock);
            Loop = new Capture(true, System.IO.Path.Combine(folder, "loop-" + stamp + ".raw"), Clock);
        }

        public void Start()
        {
            Mic.Start();
            Loop.Start();
            Clock.Start();
        }

        public float Level { get { return Math.Max(Mic.Level, Loop.Level); } }
    }

    // ------------------------------------------------------------------ The black shape

    /// <summary>
    /// Draws the notch (Dock = 1: flat top, small outward curves where it meets the screen edge, round bottom corners),
    /// the pill (Dock = 0) and every step between them.
    /// </summary>
    class NotchShape : FrameworkElement
    {
        public const double Ear = 9, BottomRadius = 15;
        public static readonly DependencyProperty DockProperty = DependencyProperty.Register("Dock", typeof(double), typeof(NotchShape),
            new FrameworkPropertyMetadata(1.0, FrameworkPropertyMetadataOptions.AffectsRender));
        public double Dock { get { return (double)GetValue(DockProperty); } set { SetValue(DockProperty, value); } }
        static readonly Pen Edge = MakeEdge();

        static Pen MakeEdge()
        {
            // Only just visible: keeps the black shape apart from a black window behind it.
            Pen pen = new Pen(new SolidColorBrush(Color.FromArgb(0x30, 0xFF, 0xFF, 0xFF)), 1);
            pen.Freeze();
            return pen;
        }

        protected override void OnRender(DrawingContext dc)
        {
            double w = ActualWidth, h = ActualHeight;
            if (w < 8 || h < 8) return;
            double dock = Math.Max(0, Math.Min(1, Dock)), t = dock * 2 - 1;
            double ear = t > 0 ? Ear * t : 0, top = t < 0 ? h / 2 * -t : 0;
            double b = Math.Min(h / 2, h / 2 + (BottomRadius - h / 2) * dock);
            double y = t < 0 ? 0.5 : 0;
            StreamGeometry g = new StreamGeometry();
            using (StreamGeometryContext c = g.Open())
            {
                c.BeginFigure(new Point(top - ear, y), true, false);
                if (ear > 0) c.ArcTo(new Point(0, ear), new Size(ear, ear), 0, false, SweepDirection.Clockwise, true, true);
                if (top > 0) c.ArcTo(new Point(0, y + top), new Size(top, top), 0, false, SweepDirection.Counterclockwise, true, true);
                c.LineTo(new Point(0, h - b), true, true);
                c.ArcTo(new Point(b, h), new Size(b, b), 0, false, SweepDirection.Counterclockwise, true, true);
                c.LineTo(new Point(w - b, h), true, true);
                c.ArcTo(new Point(w, h - b), new Size(b, b), 0, false, SweepDirection.Counterclockwise, true, true);
                c.LineTo(new Point(w, y + top + ear), true, true);
                if (ear > 0) c.ArcTo(new Point(w + ear, 0), new Size(ear, ear), 0, false, SweepDirection.Clockwise, true, true);
                if (top > 0) c.ArcTo(new Point(w - top, y), new Size(top, top), 0, false, SweepDirection.Counterclockwise, true, true);
                // The top line of the notch lies on the screen edge and has no outline.
                c.LineTo(new Point(top - ear, y), t < 0, true);
            }
            g.Freeze();
            dc.DrawGeometry(Brushes.Black, Edge, g);
        }
    }

    // ------------------------------------------------------------------ The island window

    class Island : Window
    {
        const double IdleWidth = 128, RecordWidth = 208, PausedWidth = 250, BodyHeight = 32, WindowWidth = 320, WindowHeight = 44;
        static readonly Color Red = Color.FromRgb(0xFF, 0x4D, 0x5E);
        static readonly Color Amber = Color.FromRgb(0xF6, 0xB9, 0x4C);

        readonly string tempFolder;
        readonly object outGate = new object();
        Session session;
        bool paused;
        bool quitting;
        int saving;
        int exitCode;
        string singleAction = "toggle";
        string doubleAction = "pause";

        Grid pill;
        NotchShape shape;
        double bodyWidth = IdleWidth;
        ScaleTransform pillScale;
        TextBlock label;
        System.Windows.Shapes.Path micIcon;
        Ellipse recDot;
        Grid pauseIcon;
        StackPanel bars;
        Rectangle[] barShapes = new Rectangle[11];
        double[] barPhase = new double[11];
        readonly Random random = new Random();
        DispatcherTimer clickTimer, frameTimer, secondTimer, guardTimer, dragTimer;
        double smoothLevel;

        public Island(string tempFolder)
        {
            this.tempFolder = tempFolder;
            Title = "TEAMCRIBER mic";
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            Topmost = true;
            ShowInTaskbar = false;
            ShowActivated = false;
            ResizeMode = ResizeMode.NoResize;
            Width = WindowWidth;
            Height = WindowHeight;
            WindowStartupLocation = WindowStartupLocation.Manual;
            Left = SystemParameters.PrimaryScreenWidth / 2 - Width / 2;
            Top = 0;
            Content = Build();
            SourceInitialized += delegate { StartGuard(); };

            clickTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(260) };
            clickTimer.Tick += delegate { clickTimer.Stop(); Run(singleAction); };
            frameTimer = new DispatcherTimer(DispatcherPriority.Render) { Interval = TimeSpan.FromMilliseconds(33) };
            frameTimer.Tick += delegate { Animate(); };
            dragTimer = new DispatcherTimer(DispatcherPriority.Input) { Interval = TimeSpan.FromMilliseconds(12) };
            dragTimer.Tick += delegate { FollowMouse(); };
            secondTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
            secondTimer.Tick += delegate { if (session != null) { UpdateLabel(); SendState(); } };
            secondTimer.Start();
            SetLook(false);
        }

        // ---------- Look

        UIElement Build()
        {
            Grid root = new Grid();

            pill = new Grid
            {
                Width = IdleWidth, Height = BodyHeight, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Top,
                Cursor = Cursors.Hand, RenderTransformOrigin = new Point(0.5, 0),
            };
            ToolTipService.SetPlacement(pill, PlacementMode.Bottom);
            pillScale = new ScaleTransform(1, 1);
            pill.RenderTransform = pillScale;
            shape = new NotchShape();
            pill.Children.Add(shape);
            Grid inside = new Grid { ClipToBounds = true, IsHitTestVisible = false };

            StackPanel row = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };

            Grid iconBox = new Grid { Width = 22, Height = 22, Margin = new Thickness(0, 0, 6, 0) };
            micIcon = new System.Windows.Shapes.Path
            {
                Data = Geometry.Parse("M11,2 C9.3,2 8,3.3 8,5 L8,11 C8,12.7 9.3,14 11,14 C12.7,14 14,12.7 14,11 L14,5 C14,3.3 12.7,2 11,2 Z M5,10 C5,13.3 7.7,16 11,16 C14.3,16 17,13.3 17,10 M11,16 L11,20 M8,20 L14,20"),
                Stroke = Brushes.White, StrokeThickness = 1.7, StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round,
                StrokeLineJoin = PenLineJoin.Round, Fill = Brushes.Transparent, Stretch = Stretch.None,
            };
            recDot = new Ellipse { Width = 11, Height = 11, Fill = new SolidColorBrush(Red), Visibility = Visibility.Collapsed };
            pauseIcon = new Grid { Width = 12, Height = 13, Visibility = Visibility.Collapsed };
            pauseIcon.Children.Add(new Rectangle { Width = 4, Height = 13, RadiusX = 1.5, RadiusY = 1.5, Fill = new SolidColorBrush(Amber), HorizontalAlignment = HorizontalAlignment.Left });
            pauseIcon.Children.Add(new Rectangle { Width = 4, Height = 13, RadiusX = 1.5, RadiusY = 1.5, Fill = new SolidColorBrush(Amber), HorizontalAlignment = HorizontalAlignment.Right });
            iconBox.Children.Add(micIcon);
            iconBox.Children.Add(recDot);
            iconBox.Children.Add(pauseIcon);
            row.Children.Add(iconBox);

            label = new TextBlock
            {
                Foreground = new SolidColorBrush(Color.FromArgb(0xF2, 0xFF, 0xFF, 0xFF)), FontSize = 13, FontWeight = FontWeights.SemiBold,
                FontFamily = new FontFamily("Segoe UI Variable Text, Segoe UI"), VerticalAlignment = VerticalAlignment.Center, Text = "Record",
            };
            row.Children.Add(label);

            bars = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(12, 0, 0, 0), Height = 22, Visibility = Visibility.Collapsed };
            for (int i = 0; i < barShapes.Length; i++)
            {
                barShapes[i] = new Rectangle { Width = 3, Height = 3, RadiusX = 1.5, RadiusY = 1.5, Margin = new Thickness(1.5, 0, 1.5, 0), VerticalAlignment = VerticalAlignment.Center,
                    Fill = new LinearGradientBrush(Color.FromRgb(0xFF, 0x8A, 0x96), Red, 90) };
                barPhase[i] = random.NextDouble() * Math.PI * 2;
                bars.Children.Add(barShapes[i]);
            }
            row.Children.Add(bars);
            inside.Children.Add(row);
            pill.Children.Add(inside);

            pill.MouseEnter += delegate { Zoom(1.045); };
            pill.MouseLeave += delegate { Zoom(1.0); };
            pill.MouseLeftButtonDown += OnPress;
            pill.MouseLeftButtonUp += OnRelease;
            pill.ContextMenuOpening += delegate { pill.ContextMenu = BuildMenu(); };
            pill.ContextMenu = BuildMenu();
            root.Children.Add(pill);
            return root;
        }

        ContextMenu BuildMenu()
        {
            ContextMenu menu = new ContextMenu();
            MenuItem record = new MenuItem { Header = session == null ? "Start recording" : "Stop and save recording" };
            record.Click += delegate { Run("toggle"); };
            menu.Items.Add(record);
            if (session != null)
            {
                MenuItem pause = new MenuItem { Header = paused ? "Resume" : "Pause" };
                pause.Click += delegate { Run("pause"); };
                menu.Items.Add(pause);
            }
            menu.Items.Add(new Separator());
            if (posX != 0.5 || posY != 0 || monitor != "")
            {
                MenuItem home = new MenuItem { Header = "Move back to the top middle" };
                home.Click += delegate { MoveTo(0.5, 0, ""); SendMoved(); };
                menu.Items.Add(home);
            }
            MenuItem open = new MenuItem { Header = "Open TEAMCRIBER Bridge" };
            open.Click += delegate { Send("open", "{}"); };
            menu.Items.Add(open);
            menu.Opened += delegate { menuOpen = true; };
            menu.Closed += delegate { menuOpen = false; };
            return menu;
        }

        void Zoom(double to)
        {
            DoubleAnimation a = new DoubleAnimation(to, TimeSpan.FromMilliseconds(160)) { EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut } };
            pillScale.BeginAnimation(ScaleTransform.ScaleXProperty, a);
            pillScale.BeginAnimation(ScaleTransform.ScaleYProperty, a);
        }

        void Resize(double width)
        {
            // A soft spring, like a fluid island growing.
            DoubleAnimation a = new DoubleAnimation(width, TimeSpan.FromMilliseconds(520)) { EasingFunction = new ElasticEase { Oscillations = 1, Springiness = 6, EasingMode = EasingMode.EaseOut } };
            pill.BeginAnimation(WidthProperty, a);
        }

        void SetLook(bool animate)
        {
            bool recording = session != null && !paused;
            bool isPaused = session != null && paused;
            micIcon.Visibility = session == null ? Visibility.Visible : Visibility.Collapsed;
            recDot.Visibility = recording ? Visibility.Visible : Visibility.Collapsed;
            pauseIcon.Visibility = isPaused ? Visibility.Visible : Visibility.Collapsed;
            bars.Visibility = session != null ? Visibility.Visible : Visibility.Collapsed;
            double width = session == null ? IdleWidth : paused ? PausedWidth : RecordWidth;
            if (width != bodyWidth || !animate)
            {
                bodyWidth = width;
                if (animate) Resize(width); else { pill.BeginAnimation(WidthProperty, null); pill.Width = width; }
                Place();
            }
            if (session != null) frameTimer.Start(); else { frameTimer.Stop(); smoothLevel = 0; }
            pill.ToolTip = session == null
                ? "Click: " + Describe(singleAction) + (doubleAction != "none" ? "\nDouble click: " + Describe(doubleAction) : "") + "\nDrag: move it anywhere"
                : (paused ? "Paused. " : "Recording mic and computer sound. ") + "Click: " + Describe(singleAction) + (doubleAction != "none" ? "  ·  Double click: " + Describe(doubleAction) : "");
            UpdateLabel();
            if (recording)
            {
                DoubleAnimation pulse = new DoubleAnimation(1.0, 0.35, TimeSpan.FromMilliseconds(800)) { AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever };
                recDot.BeginAnimation(OpacityProperty, pulse);
            }
            else recDot.BeginAnimation(OpacityProperty, null);
        }

        static string Describe(string action)
        {
            switch (action)
            {
                case "toggle": return "start or stop";
                case "pause": return "pause or resume";
                case "open": return "open Bridge";
                default: return "nothing";
            }
        }

        void UpdateLabel()
        {
            if (session == null) { label.Text = "Record"; return; }
            TimeSpan t = TimeSpan.FromSeconds(Math.Floor(session.Clock.Seconds));
            string time = t.TotalHours >= 1 ? t.ToString(@"h\:mm\:ss") : t.ToString(@"mm\:ss");
            label.Text = paused ? "Paused  " + time : time;
        }

        /// <summary>30 times a second: while recording: the bars follow the sound.</summary>
        void Animate()
        {
            double target = session != null && !paused ? Math.Min(1.0, Math.Sqrt(session.Level) * 1.25) : 0;
            smoothLevel += (target - smoothLevel) * (target > smoothLevel ? 0.55 : 0.18);
            if (session == null) return;
            double now = Environment.TickCount / 1000.0;
            for (int i = 0; i < barShapes.Length; i++)
            {
                double centre = 1.0 - Math.Abs(i - (barShapes.Length - 1) / 2.0) / (barShapes.Length / 2.0) * 0.55;
                double wave = 0.55 + 0.45 * Math.Sin(now * 9 + barPhase[i]);
                double h = paused ? 3 : 3 + 15 * smoothLevel * centre * (0.5 + 0.5 * wave) + random.NextDouble() * 2 * smoothLevel;
                barShapes[i].Height = Math.Max(3, Math.Min(18, h));
            }
        }

        // ---------- Clicks and commands

        void OnClick()
        {
            if (doubleAction == "none") { Run(singleAction); return; }
            if (clickTimer.IsEnabled) { clickTimer.Stop(); Run(doubleAction); }
            else clickTimer.Start();
        }

        void Run(string action)
        {
            switch (action)
            {
                case "toggle": if (session == null) StartRecording(); else StopRecording(); break;
                case "pause": if (session == null) StartRecording(); else TogglePause(); break;
                case "stop": if (session != null) StopRecording(); break;
                case "open": Send("open", "{}"); break;
            }
        }

        void StartRecording()
        {
            try
            {
                Directory.CreateDirectory(tempFolder);
                session = new Session(tempFolder);
                session.Start();
                paused = false;
                SetLook(true);
                SendState();
            }
            catch (Exception ex)
            {
                session = null;
                Send("error", "{\"message\":" + Json(ex.Message) + "}");
            }
        }

        void TogglePause()
        {
            if (session == null) return;
            paused = !paused;
            if (paused) session.Clock.Pause(); else session.Clock.Start();
            SetLook(true);
            SendState();
        }

        void StopRecording()
        {
            Session s = session;
            if (s == null) return;
            session = null;
            paused = false;
            saving++;
            s.Clock.Pause();
            SetLook(true);
            SendState();
            ThreadPool.QueueUserWorkItem(delegate
            {
                s.Mic.Stop();
                s.Loop.Stop();
                if (s.Mic.Error != null) Send("log", "{\"message\":" + Json(s.Mic.Error) + "}");
                if (s.Loop.Error != null) Send("log", "{\"message\":" + Json(s.Loop.Error) + "}");
                if (s.Mic.Bytes == 0 && s.Loop.Bytes == 0)
                    Send("error", "{\"message\":" + Json("Nothing was recorded. " + (s.Mic.Error ?? s.Loop.Error ?? "Check that a microphone is connected.")) + "}");
                Send("saved", "{\"mic\":" + Stream(s.Mic) + ",\"loop\":" + Stream(s.Loop) + ",\"seconds\":" + s.Clock.Seconds.ToString("0.0", CultureInfo.InvariantCulture)
                    + ",\"startedAt\":" + s.StartedAt.ToString(CultureInfo.InvariantCulture) + "}");
                Dispatcher.BeginInvoke(new Action(delegate { saving--; if (quitting && saving == 0) Application.Current.Shutdown(exitCode); }));
            });
        }

        static string Stream(Capture c)
        {
            return "{\"path\":" + Json(c.FilePath) + ",\"format\":" + Json(c.Format) + ",\"rate\":" + c.Rate + ",\"channels\":" + c.Channels + ",\"bytes\":" + c.Bytes + "}";
        }

        void SendState()
        {
            string state = session == null ? "idle" : paused ? "paused" : "recording";
            double seconds = session == null ? 0 : session.Clock.Seconds;
            Send("state", "{\"state\":\"" + state + "\",\"elapsed\":" + seconds.ToString("0.0", CultureInfo.InvariantCulture) + "}");
        }

        public void Command(string line)
        {
            string cmd = Field(line, "cmd");
            switch (cmd)
            {
                case "config":
                    string single = Field(line, "single"), dbl = Field(line, "double");
                    if (!string.IsNullOrEmpty(single)) singleAction = single;
                    if (!string.IsNullOrEmpty(dbl)) doubleAction = dbl;
                    double x, y;
                    if (Number(Field(line, "x"), out x) && Number(Field(line, "y"), out y)) MoveTo(x, y, Field(line, "monitor") ?? "");
                    SetLook(false);
                    break;
                case "toggle": Run("toggle"); break;
                case "pause": Run("pause"); break;
                case "stop": Run("stop"); break;
                case "quit": Quit(); break;
            }
        }

        public void Quit()
        {
            if (quitting) return;
            quitting = true;
            if (session != null) StopRecording();
            else if (saving == 0) Application.Current.Shutdown(exitCode);
        }

        /// <summary>Something asked the window to close (Alt+F4, another program). Only the Bridge app may close it.</summary>
        protected override void OnClosing(CancelEventArgs e)
        {
            if (!quitting) e.Cancel = true;
            base.OnClosing(e);
        }

        /// <summary>
        /// A problem nobody expected. Most are harmless, so the island stays. When Windows can no longer draw the window
        /// it would be running but invisible: then it ends with a code that makes the Bridge app start a fresh one.
        /// </summary>
        public void Problem(Exception ex)
        {
            Send("log", "{\"message\":" + Json("Problem: " + ex.Message) + "}");
            COMException com = ex as COMException;
            bool cannotDraw = ex is OutOfMemoryException || (com != null && ((uint)com.ErrorCode & 0xFFFF0000) == 0x88980000);
            if (!cannotDraw || exitCode != 0) return;
            exitCode = 3;
            Thread last = new Thread(delegate () { Thread.Sleep(12000); Environment.Exit(3); });
            last.IsBackground = true;
            last.Start();
            Quit();
        }

        // ---------- Output and helpers

        public void Send(string evt, string json)
        {
            lock (outGate)
            {
                try { Console.Out.WriteLine(evt + " " + json); Console.Out.Flush(); } catch { }
            }
        }

        static string Json(string value)
        {
            if (value == null) return "null";
            StringBuilder sb = new StringBuilder("\"");
            foreach (char c in value)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        static bool Number(string text, out double value)
        {
            return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value) && value >= 0 && value <= 1;
        }

        /// <summary>Reads a string field from a flat JSON object (the commands are tiny and simple).</summary>
        static string Field(string json, string name)
        {
            string key = "\"" + name + "\"";
            int i = json.IndexOf(key, StringComparison.Ordinal);
            if (i < 0) return null;
            i = json.IndexOf(':', i + key.Length);
            if (i < 0) return null;
            int start = json.IndexOf('"', i + 1);
            if (start < 0) return null;
            int end = json.IndexOf('"', start + 1);
            return end < 0 ? null : json.Substring(start + 1, end - start - 1);
        }

        // ---------- Place on the screen (all in screen pixels), dragging, and staying on top

        // Where it is: the middle of the island as a part (0..1) of the screen's width, and its top as a part of the free
        // height. y = 0 is the notch at the top edge. monitor is the display's number, "" for the main screen.
        double posX = 0.5, posY = 0;
        string monitor = "";
        IntPtr hwnd = IntPtr.Zero;
        bool pressed, dragging, menuOpen;
        POINT pressAt;
        double pressCentre, pressTop;
        WinEventProc foregroundChanged;

        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct MONITORINFOEX
        {
            public int Size; public RECT Monitor, Work; public int Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device;
        }
        class Display { public RECT Area; public string Number; public bool Primary; }

        delegate bool MonitorProc(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data);
        delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
        [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorProc proc, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFOEX info);
        [DllImport("user32.dll")] static extern int GetMessagePos();
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint process, uint thread, uint flags);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hwnd, int index, int value);

        static List<Display> Displays()
        {
            List<Display> list = new List<Display>();
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate (IntPtr m, IntPtr dc, IntPtr r, IntPtr data)
            {
                MONITORINFOEX info = new MONITORINFOEX();
                info.Size = Marshal.SizeOf(typeof(MONITORINFOEX));
                if (GetMonitorInfo(m, ref info))
                {
                    string number = "";
                    foreach (char c in info.Device ?? "") if (c >= '0' && c <= '9') number += c;
                    list.Add(new Display { Area = info.Monitor, Number = number, Primary = (info.Flags & 1) != 0 });
                }
                return true;
            }, IntPtr.Zero);
            return list;
        }

        /// <summary>Screen pixels per WPF unit (display scaling).</summary>
        double PixelScale()
        {
            PresentationSource source = PresentationSource.FromVisual(this);
            return source == null || source.CompositionTarget == null ? 1 : source.CompositionTarget.TransformToDevice.M11;
        }

        /// <summary>
        /// Puts the window at its place and above all others. Runs after every change and once a second, so it also
        /// comes back after a new screen size, an unplugged monitor, or another program covering or hiding it.
        /// </summary>
        void Place()
        {
            if (hwnd == IntPtr.Zero) return;
            Display on = null;
            foreach (Display d in Displays())
            {
                if (monitor != "" && d.Number == monitor) { on = d; break; }
                if (d.Primary || on == null) on = d;
            }
            // No screen at this moment (sleeping, being plugged in): the next round finds it.
            if (on == null) return;
            double scale = PixelScale(), width = on.Area.Right - on.Area.Left, height = on.Area.Bottom - on.Area.Top;
            double half = (bodyWidth / 2 + (posY == 0 ? NotchShape.Ear : 1)) * scale;
            double centre = Math.Max(half, Math.Min(width - half, posX * width));
            int left = (int)Math.Round(on.Area.Left + centre - WindowWidth * scale / 2);
            int top = (int)Math.Round(on.Area.Top + posY * (height - (BodyHeight + 1) * scale));
            const uint NOSIZE = 0x1, NOZORDER = 0x4, NOACTIVATE = 0x10, NOOWNERZORDER = 0x200;
            // Its own menu may lie over it.
            SetWindowPos(hwnd, new IntPtr(-1), left, top, 0, 0, NOSIZE | NOACTIVATE | NOOWNERZORDER | (menuOpen ? NOZORDER : 0));
        }

        void MoveTo(double x, double y, string display)
        {
            if (dragging) return;
            posX = x; posY = y; monitor = display;
            Dock(y == 0);
            Place();
        }

        void Dock(bool notch)
        {
            double to = notch ? 1 : 0;
            if (docked == notch) return;
            docked = notch;
            shape.BeginAnimation(NotchShape.DockProperty, new DoubleAnimation(to, TimeSpan.FromMilliseconds(180)) { EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut } });
        }
        bool docked = true;

        void SendMoved()
        {
            Send("moved", "{\"x\":" + posX.ToString("0.#####", CultureInfo.InvariantCulture) + ",\"y\":" + posY.ToString("0.#####", CultureInfo.InvariantCulture)
                + ",\"monitor\":" + Json(monitor) + "}");
        }

        void OnPress(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            RECT at;
            if (!GetWindowRect(hwnd, out at)) return;
            // Where the button went down, not where the mouse is by now: on a busy PC a quick drag is already further.
            int point = GetMessagePos();
            pressAt.X = (short)(point & 0xFFFF);
            pressAt.Y = (short)((point >> 16) & 0xFFFF);
            pressCentre = (at.Left + at.Right) / 2.0;
            pressTop = at.Top;
            pressed = true;
            pill.CaptureMouse();
            Zoom(0.97);
            dragTimer.Start();
        }

        /// <summary>
        /// Is the button still down? Windows can take the mouse capture away in the middle of a drag (this window never
        /// has the focus), so the button itself is asked too.
        /// </summary>
        bool Held()
        {
            const int SM_SWAPBUTTON = 23, VK_LBUTTON = 1, VK_RBUTTON = 2;
            return pill.IsMouseCaptured || (GetAsyncKeyState(GetSystemMetrics(SM_SWAPBUTTON) != 0 ? VK_RBUTTON : VK_LBUTTON) & 0x8000) != 0;
        }

        /// <summary>Many times a second while the button is down: the island follows the mouse.</summary>
        void FollowMouse()
        {
            if (!pressed) { dragTimer.Stop(); return; }
            bool held = Held();
            // Let go: a drag still goes to where the mouse is now, a click stays a click.
            if (held || dragging) Drag();
            if (!held) Release();
        }

        void Drag()
        {
            POINT now;
            if (!GetCursorPos(out now)) return;
            double scale = PixelScale(), dx = now.X - pressAt.X, dy = now.Y - pressAt.Y;
            if (!dragging)
            {
                // A hand that shakes a little while clicking is still a click.
                if (Math.Sqrt(dx * dx + dy * dy) < 6 * scale) return;
                dragging = true;
                Zoom(1.0);
            }
            foreach (Display d in Displays())
            {
                RECT a = d.Area;
                if (now.X < a.Left || now.X >= a.Right || now.Y < a.Top || now.Y >= a.Bottom) continue;
                double width = a.Right - a.Left, free = a.Bottom - a.Top - (BodyHeight + 1) * scale;
                double x = pressCentre + dx - a.Left, y = pressTop + dy - a.Top;
                // Near the top edge it becomes the notch, and near the middle of that edge it snaps to the middle.
                if (y < 16 * scale) { y = 0; if (Math.Abs(x - width / 2) < 32 * scale) x = width / 2; }
                posX = Math.Max(0, Math.Min(1, x / width));
                posY = Math.Max(0, Math.Min(1, y / free));
                monitor = d.Primary ? "" : d.Number;
                Dock(posY == 0);
                Place();
                break;
            }
        }

        void OnRelease(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            if (pressed) Drag();
            Release();
        }

        void Release()
        {
            if (!pressed) return;
            bool moved = dragging;
            pressed = dragging = false;
            dragTimer.Stop();
            pill.ReleaseMouseCapture();
            Zoom(1.0);
            if (moved) SendMoved(); else OnClick();
        }

        void StartGuard()
        {
            hwnd = new WindowInteropHelper(this).Handle;
            Guard();
            guardTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
            guardTimer.Tick += delegate { Guard(); };
            guardTimer.Start();
            // At once when the person switches to another window. The field keeps the callback alive.
            foregroundChanged = delegate { Dispatcher.BeginInvoke(new Action(Guard)); };
            const uint EVENT_SYSTEM_FOREGROUND = 0x3;
            SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, foregroundChanged, 0, 0, 0);
        }

        /// <summary>Keeps the island visible, in place and on top, without ever taking the focus from another program.</summary>
        void Guard()
        {
            if (quitting) return;
            // Clicking the island must not take the focus away from the program the person is typing in.
            const int GWL_EXSTYLE = -20, WS_EX_NOACTIVATE = 0x08000000, WS_EX_TOOLWINDOW = 0x80;
            int style = GetWindowLong(hwnd, GWL_EXSTYLE), wanted = style | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
            if (style != wanted) SetWindowLong(hwnd, GWL_EXSTYLE, wanted);
            const int SW_SHOWNOACTIVATE = 4;
            if (IsLoaded && (IsIconic(hwnd) || !IsWindowVisible(hwnd))) ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            Place();
        }
    }

    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            string temp = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "TeamcriberIsland");
            int parent = 0;
            for (int i = 0; i + 1 < args.Length; i++)
            {
                if (args[i] == "--temp") temp = args[i + 1];
                if (args[i] == "--parent") int.TryParse(args[i + 1], out parent);
            }
            bool created;
            using (Mutex single = new Mutex(true, "Local\\TeamcriberIsland", out created))
            {
                // The island of a Bridge that was just closed or updated may still be saving: wait for it, and only then
                // remove it. Leaving here instead would leave the person without any island.
                if (!created && !Wait(single, 12000))
                {
                    EndOthers();
                    if (!Wait(single, 5000)) return 4;
                }
                // Drawn by the processor: a graphics driver that restarts (sleep, update) can not make the window vanish.
                RenderOptions.ProcessRenderMode = RenderMode.SoftwareOnly;
                Application app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                Island island = new Island(temp);
                app.DispatcherUnhandledException += delegate (object sender, DispatcherUnhandledExceptionEventArgs e) { e.Handled = true; island.Problem(e.Exception); };
                // Commands from the Bridge app, one per line. When the Bridge app is gone, the island goes too.
                Thread reader = new Thread(delegate ()
                {
                    try
                    {
                        string line;
                        while ((line = Console.In.ReadLine()) != null)
                        {
                            string copy = line;
                            island.Dispatcher.BeginInvoke(new Action(delegate { island.Command(copy); }));
                        }
                    }
                    catch { }
                    island.Dispatcher.BeginInvoke(new Action(delegate { island.Quit(); }));
                });
                reader.IsBackground = true;
                reader.Start();
                if (parent > 0)
                {
                    DispatcherTimer watch = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
                    watch.Tick += delegate
                    {
                        try { Process.GetProcessById(parent); }
                        catch { watch.Stop(); island.Quit(); }
                    };
                    watch.Start();
                }
                island.Show();
                island.Send("ready", "{}");
                return app.Run();
            }
        }

        static bool Wait(Mutex mutex, int ms)
        {
            try { return mutex.WaitOne(ms); }
            catch (AbandonedMutexException) { return true; }
        }

        static void EndOthers()
        {
            Process me = Process.GetCurrentProcess();
            foreach (Process p in Process.GetProcessesByName(me.ProcessName))
            {
                try { if (p.Id != me.Id && p.SessionId == me.SessionId) { p.Kill(); p.WaitForExit(3000); } }
                catch (Exception) { }
            }
        }
    }
}
