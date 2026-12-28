using System;
using System.Text;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class WinCap {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height, IntPtr hdcSrc, int xSrc, int ySrc, int rop);

    private const int SRCCOPY = 0x00CC0020;
    private const uint GA_ROOT = 2;
    private const uint GUI_INMOVESIZE = 0x0002;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct GUITHREADINFO {
        public uint cbSize;
        public uint flags;
        public IntPtr hwndActive;
        public IntPtr hwndFocus;
        public IntPtr hwndCapture;
        public IntPtr hwndMenuOwner;
        public IntPtr hwndMoveSize;
        public IntPtr hwndCaret;
        public RECT rcCaret;
    }

    public class WinInfo { public long hwnd; public string title; public int width; public int height; }

    public class CapResult {
        public Bitmap bitmap;
        public string method;
        public bool skippedResize;
        public string error;
        public int clientW;
        public int clientH;
    }

    public static List<WinInfo> ListWindows() {
        var list = new List<WinInfo>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;
            RECT cr;
            if (!GetClientRect(hWnd, out cr)) return true;
            int w = cr.Right - cr.Left, h = cr.Bottom - cr.Top;
            if (w < 200 || h < 120) return true;
            list.Add(new WinInfo { hwnd = hWnd.ToInt64(), title = title, width = w, height = h });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    private static bool IsTargetVisibleAt(IntPtr targetRoot, int sx, int sy) {
        var pt = new POINT { X = sx, Y = sy };
        IntPtr hit = WindowFromPoint(pt);
        if (hit == IntPtr.Zero) return false;
        if (hit == targetRoot) return true;
        return GetAncestor(hit, GA_ROOT) == targetRoot;
    }

    private static bool IsWindowMovingOrResizing(IntPtr hwnd) {
        uint pid;
        uint tid = GetWindowThreadProcessId(hwnd, out pid);
        if (tid == 0) return false;
        var gui = new GUITHREADINFO();
        gui.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
        if (GetGUIThreadInfo(tid, ref gui)) {
            if ((gui.flags & GUI_INMOVESIZE) != 0) return true;
            if (gui.hwndMoveSize != IntPtr.Zero) return true;
        }
        return false;
    }

    public static Bitmap DownscaleWidth(Bitmap src, int maxWidth) {
        if (maxWidth <= 0 || src.Width <= maxWidth) return null;
        int nh = Math.Max(100, (int)Math.Round(src.Height * ((double)maxWidth / src.Width)));
        var scaled = new Bitmap(maxWidth, nh, PixelFormat.Format32bppArgb);
        using (var gs = Graphics.FromImage(scaled)) {
            gs.InterpolationMode = InterpolationMode.Bilinear;
            gs.DrawImage(src, 0, 0, maxWidth, nh);
        }
        return scaled;
    }

    // Captures exact client canvas (strips title bar/borders, adapts live to any resize!)
    // Pass maxWidth=0 to preserve FULL NATIVE resolution for crisp title OCR & jacket cropping!
    public static CapResult CaptureClientBitmap(long hwndVal, int maxWidth) {
        var res = new CapResult();
        IntPtr hwnd = new IntPtr(hwndVal);
        if (!IsWindow(hwnd) || !IsWindowVisible(hwnd)) {
            res.error = "目标窗口已关闭或不可见";
            return res;
        }
        if (IsIconic(hwnd)) {
            res.error = "目标窗口已最小化";
            return res;
        }
        if (IsWindowMovingOrResizing(hwnd)) {
            res.skippedResize = true;
            res.method = "paused_resize";
            return res;
        }

        RECT cr;
        if (!GetClientRect(hwnd, out cr)) {
            res.error = "无法获取窗口客户区尺寸";
            return res;
        }
        int cw = cr.Right - cr.Left;
        int ch = cr.Bottom - cr.Top;
        if (cw < 160 || ch < 100) {
            res.error = "窗口尺寸过小";
            return res;
        }
        res.clientW = cw;
        res.clientH = ch;

        var origin = new POINT { X = 0, Y = 0 };
        ClientToScreen(hwnd, ref origin);
        IntPtr targetRoot = GetAncestor(hwnd, GA_ROOT);
        if (targetRoot == IntPtr.Zero) targetRoot = hwnd;

        bool visibleOnScreen =
            IsTargetVisibleAt(targetRoot, origin.X + (int)(cw * 0.85), origin.Y + (int)(ch * 0.06)) &&
            IsTargetVisibleAt(targetRoot, origin.X + (int)(cw * 0.50), origin.Y + (int)(ch * 0.50));

        Bitmap clientBmp = null;

        if (visibleOnScreen) {
            clientBmp = new Bitmap(cw, ch, PixelFormat.Format32bppArgb);
            IntPtr screenDc = GetDC(IntPtr.Zero);
            try {
                using (var g = Graphics.FromImage(clientBmp)) {
                    IntPtr dstDc = g.GetHdc();
                    try {
                        BitBlt(dstDc, 0, 0, cw, ch, screenDc, origin.X, origin.Y, SRCCOPY);
                    } finally {
                        g.ReleaseHdc(dstDc);
                    }
                }
            } finally {
                ReleaseDC(IntPtr.Zero, screenDc);
            }
            res.method = "bitblt";
        } else {
            RECT wr;
            if (!GetWindowRect(hwnd, out wr)) {
                res.error = "无法读取窗口矩形";
                return res;
            }
            int ww = wr.Right - wr.Left;
            int wh = wr.Bottom - wr.Top;
            if (ww < 160 || wh < 100) {
                res.error = "窗口矩形无效";
                return res;
            }
            using (var fullBmp = new Bitmap(ww, wh, PixelFormat.Format32bppArgb)) {
                using (var g = Graphics.FromImage(fullBmp)) {
                    IntPtr hdc = g.GetHdc();
                    try {
                        bool ok = PrintWindow(hwnd, hdc, 2);
                        if (!ok) PrintWindow(hwnd, hdc, 0);
                    } finally {
                        g.ReleaseHdc(hdc);
                    }
                }
                int offX = Math.Max(0, Math.Min(ww - 1, origin.X - wr.Left));
                int offY = Math.Max(0, Math.Min(wh - 1, origin.Y - wr.Top));
                int cropW = Math.Max(16, Math.Min(cw, ww - offX));
                int cropH = Math.Max(16, Math.Min(ch, wh - offY));
                clientBmp = new Bitmap(cropW, cropH, PixelFormat.Format32bppArgb);
                using (var gc = Graphics.FromImage(clientBmp)) {
                    gc.DrawImage(fullBmp, new Rectangle(0, 0, cropW, cropH), new Rectangle(offX, offY, cropW, cropH), GraphicsUnit.Pixel);
                }
            }
            res.method = "printwindow";
        }

        if (maxWidth > 0 && clientBmp.Width > maxWidth) {
            var scaled = DownscaleWidth(clientBmp, maxWidth);
            clientBmp.Dispose();
            res.bitmap = scaled;
        } else {
            res.bitmap = clientBmp;
        }
        return res;
    }
}
