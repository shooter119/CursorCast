using System;

namespace CursorCast.Net
{
    public interface IMessageClient : IDisposable
    {
        void Start();
    }
}
