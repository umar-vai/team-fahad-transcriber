// TEAMCRIBER mic island: a small glass pill at the top middle of the screen that records the microphone and the
// computer's own sound. Started and controlled by the Bridge app (bridge/src/recorder.js) through standard input
// (one JSON command per line) and standard output (one "<event> <json>" line per event).
//
// Written for the C# 5 compiler that ships with .NET Framework 4 (csc.exe), so it builds on any Windows PC:
//   csc /target:winexe /out:TeamcriberIsland.exe /lib:<Framework64>\v4.0.30319\WPF
//       /r:PresentationFramework.dll /r:PresentationCore.dll /r:WindowsBase.dll /r:System.Xaml.dll Island.cs
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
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

    // ------------------------------------------------------------------ The island window

    class Island : Window
    {
        const double IdleWidth = 132, RecordWidth = 268, PausedWidth = 236, PillHeight = 40, PillTop = 10, WindowWidth = 420, WindowHeight = 86;
        static readonly Color Teal = Color.FromRgb(0x3F, 0xD5, 0xB8);
        static readonly Color Red = Color.FromRgb(0xFF, 0x4D, 0x5E);
        static readonly Color Amber = Color.FromRgb(0xF6, 0xB9, 0x4C);

        readonly string tempFolder;
        readonly object outGate = new object();
        Session session;
        bool paused;
        bool quitting;
        string singleAction = "toggle";
        string doubleAction = "pause";

        Border pill, glow, gloss, rim;
        Image backdrop;
        Border glassTint;
        DispatcherTimer backdropTimer;
        bool backdropOn;
        ScaleTransform pillScale;
        TextBlock label;
        System.Windows.Shapes.Path micIcon;
        Ellipse recDot;
        Grid pauseIcon;
        StackPanel bars;
        Rectangle[] barShapes = new Rectangle[11];
        double[] barPhase = new double[11];
        readonly Random random = new Random();
        DispatcherTimer clickTimer, frameTimer, secondTimer, topTimer;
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
            Left = SystemParameters.PrimaryScreenWidth / 2 - Width / 2;
            Top = 0;
            Content = Build();
            SourceInitialized += delegate { MakeNoActivate(); StartBackdrop(); };

            clickTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(260) };
            clickTimer.Tick += delegate { clickTimer.Stop(); Run(singleAction); };
            frameTimer = new DispatcherTimer(DispatcherPriority.Render) { Interval = TimeSpan.FromMilliseconds(33) };
            frameTimer.Tick += delegate { Animate(); };
            frameTimer.Start();
            secondTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
            secondTimer.Tick += delegate { if (session != null) { UpdateLabel(); SendState(); } };
            secondTimer.Start();
            // Full screen programs can push the island down; put it back on top now and then.
            topTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
            topTimer.Tick += delegate { Topmost = false; Topmost = true; };
            topTimer.Start();
            SetLook(false);
        }

        // ---------- Look

        UIElement Build()
        {
            Grid root = new Grid();

            glow = new Border
            {
                Width = IdleWidth, Height = PillHeight, CornerRadius = new CornerRadius(PillHeight / 2),
                HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 10, 0, 0),
                BorderThickness = new Thickness(3), BorderBrush = new SolidColorBrush(Teal), Opacity = 0,
                Effect = new BlurEffect { Radius = 16 }, IsHitTestVisible = false,
            };
            root.Children.Add(glow);

            pill = new Border
            {
                Width = IdleWidth, Height = PillHeight, CornerRadius = new CornerRadius(PillHeight / 2),
                HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 10, 0, 0),
                BorderThickness = new Thickness(1), Cursor = Cursors.Hand, ClipToBounds = false,
                Background = new LinearGradientBrush(Color.FromArgb(0xE0, 0x24, 0x28, 0x30), Color.FromArgb(0xEE, 0x0C, 0x0E, 0x13), 90),
                BorderBrush = new LinearGradientBrush(Color.FromArgb(0x7A, 0xFF, 0xFF, 0xFF), Color.FromArgb(0x14, 0xFF, 0xFF, 0xFF), 90),
                Effect = new DropShadowEffect { BlurRadius = 22, ShadowDepth = 4, Direction = 270, Opacity = 0.45, Color = Colors.Black },
                RenderTransformOrigin = new Point(0.5, 0.5),
                ToolTip = "TEAMCRIBER mic",
            };
            pillScale = new ScaleTransform(1, 1);
            pill.RenderTransform = pillScale;

            Grid inside = new Grid();
            // Liquid glass: a blurred, brightened copy of the screen behind the pill (see CaptureBackdrop), a faint tint,
            // a bright curved rim and a soft light on the upper half. Without the copy (older Windows) the dark fill stays.
            backdrop = new Image { Stretch = Stretch.Fill, Width = WindowWidth, Height = WindowHeight, HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, -(PillTop + 1), 0, 0), IsHitTestVisible = false, Visibility = Visibility.Collapsed,
                Effect = new BlurEffect { Radius = 18, KernelType = KernelType.Gaussian } };
            inside.Children.Add(backdrop);
            Border tint = new Border { IsHitTestVisible = false, Visibility = Visibility.Collapsed,
                Background = new LinearGradientBrush(Color.FromArgb(0x38, 0xFF, 0xFF, 0xFF), Color.FromArgb(0x70, 0x0A, 0x10, 0x18), 90) };
            inside.Children.Add(tint);
            glassTint = tint;
            // Light bending at the edge: a bright rim that is strongest at the top left and bottom right, like a thick glass lens.
            rim = new Border
            {
                CornerRadius = new CornerRadius(PillHeight / 2), IsHitTestVisible = false, BorderThickness = new Thickness(1.5), Margin = new Thickness(0.5),
                BorderBrush = new LinearGradientBrush(new GradientStopCollection {
                    new GradientStop(Color.FromArgb(0xE0, 0xFF, 0xFF, 0xFF), 0.0), new GradientStop(Color.FromArgb(0x10, 0xFF, 0xFF, 0xFF), 0.35),
                    new GradientStop(Color.FromArgb(0x10, 0xFF, 0xFF, 0xFF), 0.65), new GradientStop(Color.FromArgb(0x90, 0xFF, 0xFF, 0xFF), 1.0) }, new Point(0, 0), new Point(1, 1)),
            };
            gloss = new Border
            {
                CornerRadius = new CornerRadius(PillHeight / 2, PillHeight / 2, 8, 8), Height = PillHeight / 2 - 1, VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(6, 1, 6, 0), IsHitTestVisible = false,
                Background = new LinearGradientBrush(Color.FromArgb(0x50, 0xFF, 0xFF, 0xFF), Color.FromArgb(0x00, 0xFF, 0xFF, 0xFF), 90),
            };
            inside.Children.Add(gloss);
            inside.Children.Add(rim);
            pill.SizeChanged += delegate
            {
                double w = Math.Max(1, pill.ActualWidth - 2), h = Math.Max(1, pill.ActualHeight - 2);
                inside.Clip = new RectangleGeometry(new Rect(0, 0, w, h), h / 2, h / 2);
            };

            StackPanel row = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };

            Grid iconBox = new Grid { Width = 22, Height = 22, Margin = new Thickness(0, 0, 8, 0) };
            micIcon = new System.Windows.Shapes.Path
            {
                Data = Geometry.Parse("M11,2 C9.3,2 8,3.3 8,5 L8,11 C8,12.7 9.3,14 11,14 C12.7,14 14,12.7 14,11 L14,5 C14,3.3 12.7,2 11,2 Z M5,10 C5,13.3 7.7,16 11,16 C14.3,16 17,13.3 17,10 M11,16 L11,20 M8,20 L14,20"),
                Stroke = Brushes.White, StrokeThickness = 1.7, StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round,
                StrokeLineJoin = PenLineJoin.Round, Fill = Brushes.Transparent, Stretch = Stretch.None,
            };
            recDot = new Ellipse { Width = 11, Height = 11, Fill = new SolidColorBrush(Red), Visibility = Visibility.Collapsed,
                Effect = new DropShadowEffect { BlurRadius = 10, ShadowDepth = 0, Color = Red, Opacity = 0.9 } };
            pauseIcon = new Grid { Width = 12, Height = 13, Visibility = Visibility.Collapsed };
            pauseIcon.Children.Add(new Rectangle { Width = 4, Height = 13, RadiusX = 1.5, RadiusY = 1.5, Fill = new SolidColorBrush(Amber), HorizontalAlignment = HorizontalAlignment.Left });
            pauseIcon.Children.Add(new Rectangle { Width = 4, Height = 13, RadiusX = 1.5, RadiusY = 1.5, Fill = new SolidColorBrush(Amber), HorizontalAlignment = HorizontalAlignment.Right });
            iconBox.Children.Add(micIcon);
            iconBox.Children.Add(recDot);
            iconBox.Children.Add(pauseIcon);
            row.Children.Add(iconBox);

            label = new TextBlock
            {
                Foreground = new SolidColorBrush(Color.FromArgb(0xF2, 0xFF, 0xFF, 0xFF)), FontSize = 13.5, FontWeight = FontWeights.SemiBold,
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
            pill.Child = inside;

            pill.MouseEnter += delegate { Zoom(1.045); };
            pill.MouseLeave += delegate { Zoom(1.0); };
            pill.MouseLeftButtonDown += delegate { Zoom(0.97); };
            pill.MouseLeftButtonUp += OnClick;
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
            MenuItem open = new MenuItem { Header = "Open TEAMCRIBER Bridge" };
            open.Click += delegate { Send("open", "{}"); };
            menu.Items.Add(open);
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
            glow.BeginAnimation(WidthProperty, a);
        }

        void SetLook(bool animate)
        {
            bool recording = session != null && !paused;
            bool isPaused = session != null && paused;
            micIcon.Visibility = session == null ? Visibility.Visible : Visibility.Collapsed;
            recDot.Visibility = recording ? Visibility.Visible : Visibility.Collapsed;
            pauseIcon.Visibility = isPaused ? Visibility.Visible : Visibility.Collapsed;
            bars.Visibility = session != null ? Visibility.Visible : Visibility.Collapsed;
            ((SolidColorBrush)glow.BorderBrush).Color = recording ? Red : isPaused ? Amber : Teal;
            double width = session == null ? IdleWidth : paused ? PausedWidth : RecordWidth;
            if (animate) Resize(width); else { pill.Width = width; glow.Width = width; }
            pill.ToolTip = session == null
                ? "Click: " + Describe(singleAction) + (doubleAction != "none" ? "\nDouble click: " + Describe(doubleAction) : "")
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

        /// <summary>30 times a second: bars and glow follow the sound.</summary>
        void Animate()
        {
            double target = session != null && !paused ? Math.Min(1.0, Math.Sqrt(session.Level) * 1.25) : 0;
            smoothLevel += (target - smoothLevel) * (target > smoothLevel ? 0.55 : 0.18);
            glow.Opacity = session == null ? 0 : paused ? 0.35 : 0.25 + smoothLevel * 0.75;
            if (session == null) return;
            double now = Environment.TickCount / 1000.0;
            for (int i = 0; i < barShapes.Length; i++)
            {
                double centre = 1.0 - Math.Abs(i - (barShapes.Length - 1) / 2.0) / (barShapes.Length / 2.0) * 0.55;
                double wave = 0.55 + 0.45 * Math.Sin(now * 9 + barPhase[i]);
                double h = paused ? 3 : 3 + 19 * smoothLevel * centre * (0.5 + 0.5 * wave) + random.NextDouble() * 2 * smoothLevel;
                barShapes[i].Height = Math.Max(3, Math.Min(22, h));
            }
        }

        // ---------- Clicks and commands

        void OnClick(object sender, MouseButtonEventArgs e)
        {
            Zoom(1.045);
            e.Handled = true;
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
                if (quitting) Dispatcher.BeginInvoke(new Action(delegate { Application.Current.Shutdown(); }));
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
            else Application.Current.Shutdown();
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

        // ---------- Glass backdrop: a copy of the screen behind the island, refreshed a few times a second.

        [StructLayout(LayoutKind.Sequential)]
        struct BmpHeader { public int Size, Width, Height; public short Planes, BitCount; public int Compression, SizeImage, XPels, YPels, ClrUsed, ClrImportant; }

        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int w, int h);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
        [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h, IntPtr src, int sx, int sy, int rop);
        [DllImport("gdi32.dll")] static extern int GetDIBits(IntPtr dc, IntPtr bmp, uint start, uint lines, byte[] bits, ref BmpHeader info, uint usage);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);

        /// <summary>Hides the island from screen copies (Windows 10 2004 and newer) so it can copy what is behind it without copying itself.</summary>
        void StartBackdrop()
        {
            try
            {
                IntPtr hwnd = new WindowInteropHelper(this).Handle;
                const uint WDA_EXCLUDEFROMCAPTURE = 0x11;
                if (!SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)) return;
                backdropTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(250) };
                backdropTimer.Tick += delegate { CaptureBackdrop(); };
                backdropTimer.Start();
                CaptureBackdrop();
            }
            catch (Exception) { }
        }

        void CaptureBackdrop()
        {
            IntPtr screen = IntPtr.Zero, mem = IntPtr.Zero, bmp = IntPtr.Zero;
            try
            {
                PresentationSource source = PresentationSource.FromVisual(this);
                if (source == null || source.CompositionTarget == null) return;
                double sx = source.CompositionTarget.TransformToDevice.M11, sy = source.CompositionTarget.TransformToDevice.M22;
                int x = (int)Math.Round(Left * sx), y = (int)Math.Round(Top * sy), w = (int)Math.Round(WindowWidth * sx), h = (int)Math.Round(WindowHeight * sy);
                if (w < 8 || h < 8) return;
                screen = GetDC(IntPtr.Zero);
                mem = CreateCompatibleDC(screen);
                bmp = CreateCompatibleBitmap(screen, w, h);
                IntPtr old = SelectObject(mem, bmp);
                bool ok = BitBlt(mem, 0, 0, w, h, screen, x, y, 0x00CC0020);
                SelectObject(mem, old);
                if (!ok) return;
                BmpHeader info = new BmpHeader { Size = 40, Width = w, Height = -h, Planes = 1, BitCount = 32, Compression = 0 };
                byte[] bits = new byte[w * h * 4];
                if (GetDIBits(mem, bmp, 0, (uint)h, bits, ref info, 0) == 0) return;
                BitmapSource image = BitmapSource.Create(w, h, 96, 96, PixelFormats.Bgr32, null, bits, w * 4);
                image.Freeze();
                backdrop.Source = image;
                if (!backdropOn)
                {
                    backdropOn = true;
                    backdrop.Visibility = Visibility.Visible;
                    glassTint.Visibility = Visibility.Visible;
                    pill.Background = Brushes.Transparent;
                }
            }
            catch (Exception) { }
            finally
            {
                if (bmp != IntPtr.Zero) DeleteObject(bmp);
                if (mem != IntPtr.Zero) DeleteDC(mem);
                if (screen != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screen);
            }
        }

        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hwnd, int index, int value);

        /// <summary>Clicking the island must not take the focus away from the program the person is typing in.</summary>
        void MakeNoActivate()
        {
            IntPtr hwnd = new WindowInteropHelper(this).Handle;
            const int GWL_EXSTYLE = -20, WS_EX_NOACTIVATE = 0x08000000, WS_EX_TOOLWINDOW = 0x80;
            SetWindowLong(hwnd, GWL_EXSTYLE, GetWindowLong(hwnd, GWL_EXSTYLE) | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW);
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
                if (!created) return 0;
                Application app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                Island island = new Island(temp);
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
                app.Run();
            }
            return 0;
        }
    }
}
