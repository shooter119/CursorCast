using System;
using System.Runtime.InteropServices;
using System.Text;

namespace CursorCast.Input
{
    /// <summary>
    /// Guards remote control keys (Enter / Backspace / Ctrl+Z) against accidental execution
    /// on Desktop, Taskbar, or non-editing File Explorer windows.
    /// Never reads or transmits window titles or process info.
    /// </summary>
    public static class ForegroundGuard
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left, Top, Right, Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct GUITHREADINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        private static string GetWindowClassName(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return string.Empty;
            var sb = new StringBuilder(128);
            int len = GetClassName(hWnd, sb, sb.Capacity);
            return len > 0 ? sb.ToString(0, len) : string.Empty;
        }

        public static bool IsSafeForRemoteControlKey()
        {
            IntPtr fg = GetForegroundWindow();
            if (fg == IntPtr.Zero)
            {
                return false;
            }

            string topClass = GetWindowClassName(fg);

            // Block Desktop & Taskbar
            if (string.Equals(topClass, "Progman", StringComparison.OrdinalIgnoreCase)
                || string.Equals(topClass, "WorkerW", StringComparison.OrdinalIgnoreCase)
                || string.Equals(topClass, "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase)
                || string.Equals(topClass, "Shell_SecondaryTrayWnd", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            // Block File Explorer unless focus is inside an Edit / RichEdit* text control
            if (string.Equals(topClass, "CabinetWClass", StringComparison.OrdinalIgnoreCase)
                || string.Equals(topClass, "ExploreWClass", StringComparison.OrdinalIgnoreCase))
            {
                uint pid;
                uint tid = GetWindowThreadProcessId(fg, out pid);
                var gti = new GUITHREADINFO { cbSize = Marshal.SizeOf(typeof(GUITHREADINFO)) };
                if (!GetGUIThreadInfo(tid, ref gti) || gti.hwndFocus == IntPtr.Zero)
                {
                    return false;
                }
                string focusClass = GetWindowClassName(gti.hwndFocus);
                bool isEditable = string.Equals(focusClass, "Edit", StringComparison.OrdinalIgnoreCase)
                    || focusClass.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase);
                return isEditable;
            }

            return true;
        }
    }
}
