using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Windows.Media.Ocr;

internal sealed class CaptureOptions {
    public long windowHwnd { get; set; }
    public string windowTitle { get; set; }
    public int targetFps { get; set; }
    public int previewFps { get; set; }
    public string previewPipe { get; set; }
    public int id { get; set; }
    public bool scanJudges { get; set; }
    public bool readMeta { get; set; }
    public bool checkResult { get; set; }
    public bool checkSongSelect { get; set; }
    public bool wantResultCrop { get; set; }
    public bool wantSongSelectCrop { get; set; }
    public string jacketPath { get; set; }
    public string debugPath { get; set; }
}

// Readback already scales the client area to at most 768 pixels wide. Only
// clone a due frame when the previous encode/write has finished.
internal sealed class PreviewChannel : IDisposable {
    public readonly int Fps;
    public readonly string Name;
    private long next;
    private int busy;
    private volatile bool stopped;
    private NamedPipeClientStream pipe;

    public PreviewChannel(int fps, string name) {
        Fps = fps;
        Name = name;
    }

    public void Offer(Bitmap image, long ticks) {
        if (ticks < next || stopped || Interlocked.CompareExchange(ref busy, 1, 0) != 0) return;
        long interval = TimeSpan.TicksPerSecond / Fps;
        next = (next == 0 ? ticks : Math.Max(next, ticks - interval / 2)) + interval;
        Bitmap copy = null;
        try {
            copy = (Bitmap)image.Clone();
            if (ThreadPool.QueueUserWorkItem(Write, copy)) return;
        } catch (Exception) { }
        if (copy != null) copy.Dispose();
        Volatile.Write(ref busy, 0);
    }

    private void Write(object state) {
        try {
            using (var image = (Bitmap)state) {
                if (stopped) return;
                var client = pipe;
                if (client == null) {
                    client = new NamedPipeClientStream(".", Name, PipeDirection.Out, PipeOptions.Asynchronous);
                    pipe = client;
                    if (stopped) { Disconnect(); return; }
                    client.Connect(0);
                }
                using (var jpeg = new MemoryStream()) {
                    if (stopped) return;
                    image.Save(jpeg, ImageFormat.Jpeg);
                    int length = (int)jpeg.Length;
                    if (stopped) return;
                    byte[] header = BitConverter.GetBytes(IPAddress.HostToNetworkOrder(length));
                    // Drop a blocked stream with its partial packet. A new
                    // connection always starts on a frame boundary.
                    if (!client.WriteAsync(header, 0, header.Length).Wait(100) ||
                        !client.WriteAsync(jpeg.GetBuffer(), 0, length).Wait(100)) Disconnect();
                }
            }
        } catch (Exception) { Disconnect(); }
        finally { Volatile.Write(ref busy, 0); }
    }

    private void Disconnect() {
        var client = Interlocked.Exchange(ref pipe, null);
        if (client != null) client.Dispose();
    }

    public void Dispose() {
        stopped = true;
        Disconnect();
    }
}

internal sealed class WindowWorker {
    private sealed class Frame {
        public Bitmap image;
        public Rectangle crop;
        public long ticks;
        public double capMs;
        public int sequence;
    }

    private readonly AutoResetEvent wake = new AutoResetEvent(false);
    private Frame pending;
    private int captured, dropped;
    private volatile int targetFps = 60;
    private volatile PreviewChannel preview;
    private volatile bool playing;
    private CaptureOptions details;
    private WindowRecognition background;
    private string debugPath;
    private readonly JavaScriptSerializer output = new JavaScriptSerializer();
    private readonly JavaScriptSerializer input = new JavaScriptSerializer();

    private void Send(object message) {
        lock (output) Console.WriteLine(output.Serialize(message));
    }

    private void Configure(CaptureOptions options) {
        targetFps = Math.Max(2, Math.Min(60, options.targetFps));
        var current = preview;
        if (current == null || current.Fps != options.previewFps || current.Name != options.previewPipe) {
            bool enabled = (options.previewFps == 15 || options.previewFps == 30) && !String.IsNullOrEmpty(options.previewPipe);
            preview = enabled ? new PreviewChannel(options.previewFps, options.previewPipe) : null;
            if (current != null) current.Dispose();
        }
        playing = options.scanJudges;
        if (options.readMeta || options.checkResult || options.checkSongSelect)
            Interlocked.Exchange(ref details, options);
        if (!String.IsNullOrEmpty(options.debugPath)) Interlocked.Exchange(ref debugPath, options.debugPath);
    }

    private void ReadCommands() {
        try {
            string line;
            while ((line = Console.ReadLine()) != null) Configure(input.Deserialize<CaptureOptions>(line));
        } finally {
            // EOF means the parent server stopped, even if the source is static.
            Environment.Exit(0);
        }
    }

    private void Publish(Bitmap image, Bitmap snapshot, long ticks, double capMs, Rectangle crop) {
        var channel = preview;
        if (channel != null) channel.Offer(image, ticks);
        var frame = new Frame { image = image, crop = crop, ticks = ticks, capMs = capMs, sequence = ++captured };
        // Never build up a queue of old frames behind a slow OCR call.
        var skipped = Interlocked.Exchange(ref pending, frame);
        if (skipped != null) {
            skipped.image.Dispose();
            Interlocked.Increment(ref dropped);
        }
        wake.Set();
        if (snapshot == null) return;
        var request = Interlocked.Exchange(ref details, null);
        ThreadPool.QueueUserWorkItem(delegate {
            using (snapshot) {
                try {
                    if (background == null) background = new WindowRecognition();
                    Send(new { id = request.id, details = background.Details(snapshot, request) });
                } catch (Exception ex) { Send(new { id = request.id, detailError = ex.Message }); }
            }
        });
    }

    private void Recognize(long hwnd) {
        var hud = new WindowRecognition();
        using (hud.Vision) {
            var ready = hud.Vision.Status();
            ready["ready"] = true;
            ready["hwnd"] = hwnd;
            ready["languages"] = OcrEngine.AvailableRecognizerLanguages.Select(lang => lang.LanguageTag).ToArray();
            Send(ready);
            ProcessFrames(hud);
        }
    }

    private void ProcessFrames(WindowRecognition hud) {
        long lastLine = 0;
        while (true) {
            wake.WaitOne();
            var frame = Interlocked.Exchange(ref pending, null);
            if (frame == null) continue;
            var sw = Stopwatch.StartNew();
            using (var client = frame.image) {
                bool scanLine = playing && frame.ticks - lastLine >= TimeSpan.TicksPerMillisecond * 30;
                if (scanLine) lastLine = frame.ticks;
                var data = hud.Analyze(client, playing, scanLine, Interlocked.Exchange(ref debugPath, null));
                Send(new { frame.sequence, frame.ticks, frame.capMs, dropped, ms = sw.Elapsed.TotalMilliseconds,
                    width = frame.crop.Width, height = frame.crop.Height, ocr = data });
            }
        }
    }

    private void Run() {
        var options = input.Deserialize<CaptureOptions>(Console.ReadLine());
        Configure(options);
        var window = new WindowCapture(options.windowHwnd, options.windowTitle);
        new Thread(ReadCommands) { IsBackground = true }.Start();
        new Thread(() => {
            try { Recognize(window.Handle); }
            catch (Exception ex) { Send(new { error = ex.Message }); Environment.Exit(1); }
        }) { IsBackground = true }.Start();
        window.Run(() => targetFps, () => Volatile.Read(ref details) != null, Publish);
    }

    [MTAThread]
    public static int Main() {
#if HAS_OPENCV
        AppDomain.CurrentDomain.AssemblyResolve += PhiOpenCv.ResolveAssembly;
#endif
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        var worker = new WindowWorker();
        try { worker.Run(); }
        catch (Exception ex) {
            worker.Send(new { error = ex.Message, code = ex.HResult, duplicateWindows = ex.Data["duplicateWindows"] });
            return 1;
        }
        return 0;
    }
}
