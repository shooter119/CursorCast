using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace CursorCast.Input
{
    /// <summary>
    /// Fallback channel for multiline or long text:
    /// - Waits up to 500ms for physical modifier keys to release
    /// - Backs up ONLY CF_UNICODETEXT (never clones bitmaps/OLE); degrades to UnicodeInjector if non-text clip exists
    /// - Writes text + ExcludeClipboardContentFromMonitorProcessing + CanIncludeInClipboardHistory=0 in one transaction
    /// - Sends Ctrl+V, waits 200ms, restores only original plain text
    /// </summary>
    public static class ClipboardInjector
    {
        private const uint CF_UNICODETEXT = 13;
        private const uint GMEM_MOVEABLE = 0x0002;

        private const int VK_SHIFT = 0x10;
        private const int VK_CONTROL = 0x11;
        private const int VK_MENU = 0x12;
        private const int VK_LWIN = 0x5B;
        private const int VK_RWIN = 0x5C;

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool OpenClipboard(IntPtr hWndNewOwner);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseClipboard();

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool EmptyClipboard();

        [DllImport("user32.dll")]
        private static extern bool IsClipboardFormatAvailable(uint format);

        [DllImport("user32.dll")]
        private static extern uint EnumClipboardFormats(uint format);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetClipboardData(uint uFormat);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint RegisterClipboardFormat(string lpszFormat);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GlobalLock(IntPtr hMem);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GlobalUnlock(IntPtr hMem);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GlobalFree(IntPtr hMem);

        private static bool AreModifiersPressed()
        {
            return (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0
                || (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0
                || (GetAsyncKeyState(VK_MENU) & 0x8000) != 0
                || (GetAsyncKeyState(VK_LWIN) & 0x8000) != 0
                || (GetAsyncKeyState(VK_RWIN) & 0x8000) != 0;
        }

        private static void WaitModifiersReleased(int maxWaitMs)
        {
            int waited = 0;
            while (waited < maxWaitMs && AreModifiersPressed())
            {
                Thread.Sleep(20);
                waited += 20;
            }
        }

        private static bool TryOpenClipboardWithRetry()
        {
            for (int i = 0; i < 8; i++)
            {
                if (OpenClipboard(IntPtr.Zero)) return true;
                Thread.Sleep(15);
            }
            return false;
        }

        private static IntPtr AllocUnicodeGlobal(string text)
        {
            byte[] bytes = Encoding.Unicode.GetBytes(text + "\0");
            IntPtr hMem = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
            if (hMem == IntPtr.Zero) return IntPtr.Zero;
            IntPtr ptr = GlobalLock(hMem);
            if (ptr == IntPtr.Zero)
            {
                GlobalFree(hMem);
                return IntPtr.Zero;
            }
            Marshal.Copy(bytes, 0, ptr, bytes.Length);
            GlobalUnlock(hMem);
            return hMem;
        }

        private static IntPtr AllocDwordGlobal(uint value)
        {
            IntPtr hMem = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)4);
            if (hMem == IntPtr.Zero) return IntPtr.Zero;
            IntPtr ptr = GlobalLock(hMem);
            if (ptr == IntPtr.Zero)
            {
                GlobalFree(hMem);
                return IntPtr.Zero;
            }
            Marshal.WriteInt32(ptr, unchecked((int)value));
            GlobalUnlock(hMem);
            return hMem;
        }

        private static bool SetDataOrFree(uint format, IntPtr hMem)
        {
            if (hMem == IntPtr.Zero) return false;
            if (SetClipboardData(format, hMem) == IntPtr.Zero)
            {
                GlobalFree(hMem);
                return false;
            }
            return true;
        }

        public static InjectStatus InjectText(string text, bool protectNonTextClip)
        {
            InjectStatus result = InjectStatus.Error;
            Exception staError = null;

            var thread = new Thread(() =>
            {
                try
                {
                    result = InjectTextOnSta(text, protectNonTextClip);
                }
                catch (Exception ex)
                {
                    staError = ex;
                    result = InjectStatus.Error;
                }
            });
            thread.SetApartmentState(ApartmentState.STA);
            thread.IsBackground = true;
            thread.Start();
            thread.Join(3000);

            return staError == null ? result : InjectStatus.Error;
        }

        private static InjectStatus InjectTextOnSta(string text, bool protectNonTextClip)
        {
            WaitModifiersReleased(500);

            string backupPlainText = null;
            bool hadPlainText = false;

            if (!TryOpenClipboardWithRetry())
            {
                return UnicodeInjector.InjectText(text);
            }

            bool clipboardOpen = true;
            try
            {
                bool hasText = IsClipboardFormatAvailable(CF_UNICODETEXT);
                bool hasAnyFormat = EnumClipboardFormats(0) != 0;

                if (hasAnyFormat && !hasText && protectNonTextClip)
                {
                    // Non-text clipboard (image/file/OLE): never clobber it; degrade to Unicode SendInput.
                    CloseClipboard();
                    clipboardOpen = false;
                    return UnicodeInjector.InjectText(text);
                }

                if (hasText)
                {
                    IntPtr hData = GetClipboardData(CF_UNICODETEXT);
                    if (hData != IntPtr.Zero)
                    {
                        IntPtr ptr = GlobalLock(hData);
                        if (ptr != IntPtr.Zero)
                        {
                            try
                            {
                                backupPlainText = Marshal.PtrToStringUni(ptr);
                                hadPlainText = true;
                            }
                            finally
                            {
                                GlobalUnlock(hData);
                            }
                        }
                    }
                }

                EmptyClipboard();
                string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n");
                if (!SetDataOrFree(CF_UNICODETEXT, AllocUnicodeGlobal(normalized)))
                {
                    CloseClipboard();
                    clipboardOpen = false;
                    return UnicodeInjector.InjectText(text);
                }

                // Exclude from Windows Clipboard History, monitor processing & cloud sync in the same transaction
                uint fmtExcludeMonitor = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
                if (fmtExcludeMonitor != 0)
                {
                    SetDataOrFree(fmtExcludeMonitor, AllocDwordGlobal(0));
                }
                uint fmtCanIncludeHistory = RegisterClipboardFormat("CanIncludeInClipboardHistory");
                if (fmtCanIncludeHistory != 0)
                {
                    SetDataOrFree(fmtCanIncludeHistory, AllocDwordGlobal(0));
                }
                uint fmtCanUploadCloud = RegisterClipboardFormat("CanUploadClipboardDataToCloud");
                if (fmtCanUploadCloud != 0)
                {
                    SetDataOrFree(fmtCanUploadCloud, AllocDwordGlobal(0));
                }
            }
            finally
            {
                if (clipboardOpen)
                {
                    CloseClipboard();
                }
            }

            InjectStatus pasteStatus = UnicodeInjector.SendCtrlV();
            Thread.Sleep(200);

            // Restore only original plain text (never bitmaps/OLE)
            if (TryOpenClipboardWithRetry())
            {
                try
                {
                    EmptyClipboard();
                    if (hadPlainText && backupPlainText != null)
                    {
                        SetDataOrFree(CF_UNICODETEXT, AllocUnicodeGlobal(backupPlainText));
                    }
                }
                finally
                {
                    CloseClipboard();
                }
            }

            return pasteStatus;
        }
    }
}
