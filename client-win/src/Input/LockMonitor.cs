using System;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace CursorCast.Input
{
    /// <summary>
    /// Detects Windows workstation lock state using both SessionSwitch events
    /// and OpenInputDesktop(DESKTOP_SWITCHDESKTOP) live probing.
    /// </summary>
    public sealed class LockMonitor : IDisposable
    {
        private const uint DESKTOP_SWITCHDESKTOP = 0x0100;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseDesktop(IntPtr hDesktop);

        private volatile bool _sessionLocked;
        private bool _disposed;

        public event Action<bool> LockStateChanged;

        public LockMonitor()
        {
            SystemEvents.SessionSwitch += OnSessionSwitch;
        }

        private void OnSessionSwitch(object sender, SessionSwitchEventArgs e)
        {
            if (e.Reason == SessionSwitchReason.SessionLock)
            {
                _sessionLocked = true;
                var handler = LockStateChanged;
                if (handler != null) handler(true);
            }
            else if (e.Reason == SessionSwitchReason.SessionUnlock)
            {
                _sessionLocked = false;
                var handler = LockStateChanged;
                if (handler != null) handler(false);
            }
        }

        public bool IsWorkstationLocked()
        {
            if (_sessionLocked)
            {
                return true;
            }
            IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
            if (hDesk == IntPtr.Zero)
            {
                return true;
            }
            CloseDesktop(hDesk);
            return false;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            SystemEvents.SessionSwitch -= OnSessionSwitch;
        }
    }
}
