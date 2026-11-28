using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace CursorCast.Input
{
    public enum InjectStatus
    {
        Injected,
        BlockedUipi,
        Error
    }

    /// <summary>
    /// Primary text/key injection channel via SendInput(KEYEVENTF_UNICODE).
    /// Batches up to 64 UTF-16 code units while keeping UTF-16 surrogate pairs (Emoji) atomic.
    /// </summary>
    public static class UnicodeInjector
    {
        private const uint INPUT_KEYBOARD = 1;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const ushort VK_BACK = 0x08;
        private const ushort VK_RETURN = 0x0D;
        private const ushort VK_CONTROL = 0x11;
        private const ushort VK_V = 0x56;
        private const ushort VK_Z = 0x5A;

        private const int BatchCharLimit = 64;

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        private static INPUT MakeUnicodeEvent(ushort codeUnit, bool keyUp)
        {
            return new INPUT
            {
                type = INPUT_KEYBOARD,
                U = new InputUnion
                {
                    ki = new KEYBDINPUT
                    {
                        wVk = 0,
                        wScan = codeUnit,
                        dwFlags = KEYEVENTF_UNICODE | (keyUp ? KEYEVENTF_KEYUP : 0),
                        time = 0,
                        dwExtraInfo = UIntPtr.Zero
                    }
                }
            };
        }

        private static INPUT MakeVirtualKeyEvent(ushort vk, bool keyUp)
        {
            return new INPUT
            {
                type = INPUT_KEYBOARD,
                U = new InputUnion
                {
                    ki = new KEYBDINPUT
                    {
                        wVk = vk,
                        wScan = 0,
                        dwFlags = keyUp ? KEYEVENTF_KEYUP : 0,
                        time = 0,
                        dwExtraInfo = UIntPtr.Zero
                    }
                }
            };
        }

        private static InjectStatus DispatchBatch(List<INPUT> events)
        {
            if (events.Count == 0) return InjectStatus.Injected;
            INPUT[] arr = events.ToArray();
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0)
            {
                return InjectStatus.BlockedUipi;
            }
            return sent == arr.Length ? InjectStatus.Injected : InjectStatus.Error;
        }

        public static InjectStatus InjectText(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return InjectStatus.Injected;
            }

            // Normalize CRLF -> LF so we emit clean Return keystrokes
            string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n");
            var batch = new List<INPUT>(BatchCharLimit * 2);
            int charsInBatch = 0;

            for (int i = 0; i < normalized.Length; i++)
            {
                char ch = normalized[i];

                // Never split a UTF-16 surrogate pair across batches
                if (char.IsHighSurrogate(ch) && i + 1 < normalized.Length && char.IsLowSurrogate(normalized[i + 1]))
                {
                    if (charsInBatch + 2 > BatchCharLimit && batch.Count > 0)
                    {
                        var st = DispatchBatch(batch);
                        if (st != InjectStatus.Injected) return st;
                        batch.Clear();
                        charsInBatch = 0;
                    }
                    char low = normalized[++i];
                    batch.Add(MakeUnicodeEvent(ch, false));
                    batch.Add(MakeUnicodeEvent(low, false));
                    batch.Add(MakeUnicodeEvent(ch, true));
                    batch.Add(MakeUnicodeEvent(low, true));
                    charsInBatch += 2;
                    continue;
                }

                if (charsInBatch >= BatchCharLimit && batch.Count > 0)
                {
                    var st = DispatchBatch(batch);
                    if (st != InjectStatus.Injected) return st;
                    batch.Clear();
                    charsInBatch = 0;
                }

                if (ch == '\n')
                {
                    batch.Add(MakeVirtualKeyEvent(VK_RETURN, false));
                    batch.Add(MakeVirtualKeyEvent(VK_RETURN, true));
                }
                else
                {
                    batch.Add(MakeUnicodeEvent(ch, false));
                    batch.Add(MakeUnicodeEvent(ch, true));
                }
                charsInBatch++;
            }

            return DispatchBatch(batch);
        }

        public static InjectStatus SendEnter()
        {
            return DispatchBatch(new List<INPUT>
            {
                MakeVirtualKeyEvent(VK_RETURN, false),
                MakeVirtualKeyEvent(VK_RETURN, true)
            });
        }

        public static InjectStatus SendBackspace()
        {
            return DispatchBatch(new List<INPUT>
            {
                MakeVirtualKeyEvent(VK_BACK, false),
                MakeVirtualKeyEvent(VK_BACK, true)
            });
        }

        public static InjectStatus SendCtrlZ()
        {
            return DispatchBatch(new List<INPUT>
            {
                MakeVirtualKeyEvent(VK_CONTROL, false),
                MakeVirtualKeyEvent(VK_Z, false),
                MakeVirtualKeyEvent(VK_Z, true),
                MakeVirtualKeyEvent(VK_CONTROL, true)
            });
        }

        public static InjectStatus SendCtrlV()
        {
            return DispatchBatch(new List<INPUT>
            {
                MakeVirtualKeyEvent(VK_CONTROL, false),
                MakeVirtualKeyEvent(VK_V, false),
                MakeVirtualKeyEvent(VK_V, true),
                MakeVirtualKeyEvent(VK_CONTROL, true)
            });
        }
    }
}
