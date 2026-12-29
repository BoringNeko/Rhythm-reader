using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using Windows.Foundation;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

// Use the WinRT contracts shipped with Windows. Neither an SDK nor a
// third-party D3D wrapper is required on the streaming PC.
internal static class WinGraphics {
    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IGraphicsCaptureItemInterop {
        IntPtr CreateForWindow(IntPtr hwnd, ref Guid iid);
    }

    [ComImport, Guid("905A0FEF-BC53-11DF-8C49-001E4FC686DA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IBufferByteAccess {
        IntPtr Buffer();
    }

    [DllImport("user32.dll")]
    internal static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out WinCap.RECT rect, int size);
    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags,
        IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);
    [DllImport("d3d11.dll")]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr result);
    [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")]
    private static extern void CopyMemory(IntPtr dst, IntPtr src, UIntPtr length);

    private static T FromAbi<T>(IntPtr pointer) {
        try { return (T)Marshal.GetObjectForIUnknown(pointer); }
        finally { Marshal.Release(pointer); }
    }

    internal static GraphicsCaptureItem CreateItem(IntPtr hwnd) {
        var factory = (IGraphicsCaptureItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
        var iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        return FromAbi<GraphicsCaptureItem>(factory.CreateForWindow(hwnd, ref iid));
    }

    internal static IDirect3DDevice CreateDevice(out IntPtr device, out IntPtr context) {
        IntPtr dxgi = IntPtr.Zero, result;
        int level;
        // D3D_DRIVER_TYPE_HARDWARE, BGRA_SUPPORT, D3D11_SDK_VERSION.
        Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20,
            IntPtr.Zero, 0, 7, out device, out level, out context));
        try {
            var iid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(device, ref iid, out dxgi));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out result));
            return FromAbi<IDirect3DDevice>(result);
        } finally {
            if (dxgi != IntPtr.Zero) Marshal.Release(dxgi);
        }
    }

    internal static T Wait<T>(IAsyncOperation<T> op) {
        try {
            using (var done = new ManualResetEventSlim(false)) {
                op.Completed = (s, status) => done.Set();
                done.Wait();
                return op.GetResults();
            }
        } finally { op.Close(); }
    }

    internal static Rectangle ClientRect(IntPtr hwnd, SizeInt32 size) {
        WinCap.RECT client, bounds;
        var origin = new WinCap.POINT();
        if (!WinCap.GetClientRect(hwnd, out client) || !WinCap.ClientToScreen(hwnd, ref origin)) return Rectangle.Empty;
        if (DwmGetWindowAttribute(hwnd, 9, out bounds, Marshal.SizeOf(typeof(WinCap.RECT))) != 0)
            WinCap.GetWindowRect(hwnd, out bounds);
        int x = Math.Max(0, origin.X - bounds.Left), y = Math.Max(0, origin.Y - bounds.Top);
        if (client.Right == size.Width && client.Bottom == size.Height) x = y = 0;
        return Rectangle.Intersect(new Rectangle(x, y, client.Right, client.Bottom), new Rectangle(0, 0, size.Width, size.Height));
    }

    internal static SoftwareBitmap ForOcr(Bitmap image) {
        var bounds = new Rectangle(0, 0, image.Width, image.Height);
        var bits = image.LockBits(bounds, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try {
            uint bytes = checked((uint)(image.Width * image.Height * 4));
            IBuffer buffer = new Windows.Storage.Streams.Buffer(bytes) { Length = bytes };
            CopyMemory(((IBufferByteAccess)buffer).Buffer(), bits.Scan0, (UIntPtr)bytes);
            return SoftwareBitmap.CreateCopyFromBuffer(buffer, BitmapPixelFormat.Bgra8,
                image.Width, image.Height, BitmapAlphaMode.Ignore);
        } finally { image.UnlockBits(bits); }
    }
}

// The capture thread exclusively owns the immediate context. Reuse one
// staging texture per window size and release the mapping before OCR.
internal sealed class Readback : IDisposable {
    [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDirect3DDxgiInterfaceAccess {
        IntPtr GetInterface(ref Guid iid);
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TextureDesc {
        public int width, height, mipLevels, arraySize, format, sampleCount, quality, usage, bindFlags, cpuAccess, misc;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Mapped {
        public IntPtr data;
        public int pitch, depthPitch;
    }
    private delegate int CreateTexture2D(IntPtr self, ref TextureDesc desc, IntPtr initial, out IntPtr texture);
    private delegate void CopyResource(IntPtr self, IntPtr dst, IntPtr src);
    private delegate int Map(IntPtr self, IntPtr resource, uint sub, uint mode, uint flags, out Mapped mapping);
    private delegate void Unmap(IntPtr self, IntPtr resource, uint sub);
    private readonly CreateTexture2D create;
    private readonly CopyResource copy;
    private readonly Map map;
    private readonly Unmap unmap;
    private readonly IntPtr device, context;
    private IntPtr staging;
    private int width, height;
    private readonly HudScaler scaler = new HudScaler();
    public readonly IDirect3DDevice Device;

    private static T Method<T>(IntPtr instance, int slot) where T : class {
        IntPtr address = Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), slot * IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(address, typeof(T));
    }

    public Readback() {
        Device = WinGraphics.CreateDevice(out device, out context);
        // ID3D11Device::CreateTexture2D and ID3D11DeviceContext methods in d3d11.h order.
        create = Method<CreateTexture2D>(device, 5);
        copy = Method<CopyResource>(context, 47);
        map = Method<Map>(context, 14);
        unmap = Method<Unmap>(context, 15);
    }

    // Interpolate two channels at a time. Coordinates are pixel centres,
    // as in the bilinear GDI+ resize used by the OBS recognizer.
    internal sealed class HudScaler {
        public const int Width = 768;
        private readonly int[] columns = new int[Width], weights = new int[Width];
        private int sourceWidth;

        private static uint Lerp(uint a, uint b, uint weight) {
            const uint mask = 0x00ff00ff;
            uint rb = ((a & mask) * (256 - weight) + (b & mask) * weight) >> 8;
            uint g = ((a & 0xff00) * (256 - weight) + (b & 0xff00) * weight) >> 8;
            return 0xff000000 | (rb & mask) | (g & 0xff00);
        }

        public unsafe Bitmap Resize(IntPtr start, int pitch, Rectangle crop) {
            if (crop.Width <= Width || pitch < crop.Width * 4) throw new ArgumentOutOfRangeException("crop");
            int w = Width, h = Math.Max(1, (int)Math.Round(crop.Height * (double)w / crop.Width));
            if (sourceWidth != crop.Width) {
                sourceWidth = crop.Width;
                for (int x = 0; x < w; x++) {
                    int u = (int)((x + 0.5) * sourceWidth * 256 / w - 128);
                    columns[x] = Math.Min(sourceWidth - 2, u >> 8);
                    weights[x] = u & 255;
                }
            }
            var result = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            var bits = result.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, result.PixelFormat);
            try {
                for (int y = 0; y < h; y++) {
                    int v = (int)((y + 0.5) * crop.Height * 256 / h - 128);
                    uint* top = (uint*)((byte*)start + (v >> 8) * pitch);
                    uint* bottom = (v >> 8) < crop.Height - 1 ? (uint*)((byte*)top + pitch) : top;
                    uint* dst = (uint*)((byte*)bits.Scan0 + y * bits.Stride);
                    for (int x = 0; x < w; x++) {
                        int i = columns[x];
                        uint weight = (uint)weights[x];
                        dst[x] = Lerp(Lerp(top[i], top[i+1], weight), Lerp(bottom[i], bottom[i+1], weight), (uint)v & 255);
                    }
                }
            } finally { result.UnlockBits(bits); }
            return result;
        }
    }

    public Bitmap Read(IDirect3DSurface surface, Rectangle crop, bool fullSize, out Bitmap snapshot) {
        snapshot = null;
        var size = surface.Description;
        if (size.Width < crop.Right || size.Height < crop.Bottom) return null;
        if (size.Width != width || size.Height != height) {
            if (staging != IntPtr.Zero) Marshal.Release(staging);
            width = size.Width;
            height = size.Height;
            var desc = new TextureDesc { width = width, height = height, mipLevels = 1, arraySize = 1,
                format = (int)size.Format, sampleCount = 1, usage = 3, cpuAccess = 0x20000 };
            Marshal.ThrowExceptionForHR(create(device, ref desc, IntPtr.Zero, out staging));
        }
        var iid = new Guid("6F15AAF2-D208-4E89-9AB4-489535D34F9C");
        var texture = ((IDirect3DDxgiInterfaceAccess)surface).GetInterface(ref iid);
        try { copy(context, staging, texture); }
        finally { Marshal.Release(texture); }
        Mapped data;
        Marshal.ThrowExceptionForHR(map(context, staging, 0, 1, 0, out data));
        try {
            var start = IntPtr.Add(data.data, crop.Top * data.pitch + crop.Left * 4);
            if (fullSize || crop.Width <= HudScaler.Width) {
                using (var source = new Bitmap(crop.Width, crop.Height, data.pitch, PixelFormat.Format32bppRgb, start)) {
                    var bounds = new Rectangle(0, 0, crop.Width, crop.Height);
                    if (fullSize) snapshot = source.Clone(bounds, PixelFormat.Format32bppRgb);
                    // Keep the same LockBits format on both sides of the scaler threshold.
                    if (crop.Width <= HudScaler.Width) return source.Clone(bounds, PixelFormat.Format32bppArgb);
                }
            }
            return scaler.Resize(start, data.pitch, crop);
        } finally { unmap(context, staging, 0); }
    }

    public void Dispose() {
        if (staging != IntPtr.Zero) Marshal.Release(staging);
        Marshal.Release(context);
        Marshal.Release(device);
        Device.Dispose();
    }
}

internal sealed class WindowCapture {
    private readonly IntPtr hwnd;
    private readonly AutoResetEvent available = new AutoResetEvent(false);
    private volatile bool closed;
    public long Handle { get { return hwnd.ToInt64(); } }

    public WindowCapture(long savedHandle, string title) {
        WinGraphics.SetProcessDpiAwarenessContext(new IntPtr(-4));
        var windows = WinCap.ListWindows();
        var selected = windows.FirstOrDefault(w => w.hwnd == savedHandle && (String.IsNullOrEmpty(title) || w.title == title));
        if (selected == null && !String.IsNullOrEmpty(title)) {
            var matches = windows.Where(w => w.title == title).ToList();
            if (matches.Count > 1) {
                var conflict = new InvalidOperationException("找到多个同名窗口，请重新选择");
                conflict.Data["duplicateWindows"] = matches.Count;
                throw conflict;
            }
            if (matches.Count == 1) selected = matches[0];
        }
        if (selected == null) throw new InvalidOperationException("等待投屏窗口恢复");
        hwnd = new IntPtr(selected.hwnd);
    }

    public void Run(Func<int> targetFps, Func<bool> needDetails, Action<Bitmap, Bitmap, long, double, Rectangle> deliver) {
        if (!GraphicsCaptureSession.IsSupported()) throw new NotSupportedException("系统不支持 Windows Graphics Capture");
        var item = WinGraphics.CreateItem(hwnd);
        var size = item.Size;
        item.Closed += (s, e) => { closed = true; available.Set(); };
        const DirectXPixelFormat format = DirectXPixelFormat.B8G8R8A8UIntNormalized;
        using (var reader = new Readback())
        using (var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(reader.Device, format, 3, size))
        using (var session = pool.CreateCaptureSession(item)) {
            pool.FrameArrived += (s, e) => available.Set();
            try { session.IsCursorCaptureEnabled = false; } catch (Exception) { }
            // MinUpdateInterval was added in Windows 11 24H2. Keep the
            // worker buildable against earlier system metadata as well.
            var minInterval = typeof(GraphicsCaptureSession).GetProperty("MinUpdateInterval");
            try { if (minInterval != null) minInterval.SetValue(session, TimeSpan.Zero); } catch (Exception) { }
            session.StartCapture();
            long next = 0;
            while (!closed && WinCap.IsWindow(hwnd) && !WinCap.IsIconic(hwnd) && WinCap.IsWindowVisible(hwnd)) {
                if (!available.WaitOne(400)) continue;
                var latest = pool.TryGetNextFrame();
                if (latest == null) continue;
                Direct3D11CaptureFrame other;
                while ((other = pool.TryGetNextFrame()) != null) {
                    latest.Dispose();
                    latest = other;
                }
                var current = latest.ContentSize;
                using (latest) {
                    if (current.Width < 160 || current.Height < 100) continue;
                    if (current.Width == size.Width && current.Height == size.Height) {
                        long ticks = latest.SystemRelativeTime.Ticks;
                        long interval = TimeSpan.TicksPerSecond / targetFps();
                        if (ticks + interval / 2 < next) continue;
                        next = Math.Max(next, ticks - interval / 2) + interval;
                        var crop = WinGraphics.ClientRect(hwnd, size);
                        if (crop.Width < 160 || crop.Height < 100) continue;
                        var sw = System.Diagnostics.Stopwatch.StartNew();
                        Bitmap snapshot;
                        var image = reader.Read(latest.Surface, crop, needDetails(), out snapshot);
                        if (image != null) deliver(image, snapshot, ticks, sw.Elapsed.TotalMilliseconds, crop);
                    }
                }
                if (current.Width != size.Width || current.Height != size.Height) {
                    size = current;
                    pool.Recreate(reader.Device, format, 3, size);
                }
            }
        }
        throw new InvalidOperationException("投屏窗口已关闭或最小化");
    }
}
