using System;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using CursorCast.Crypto;

internal static class Program
{
    private static void AssertEqual(string label, string actual, string expected)
    {
        if (!string.Equals(actual, expected, StringComparison.Ordinal))
        {
            throw new Exception($"{label} mismatch!\n  got:  {actual}\n  want: {expected}");
        }
    }

    private static void AssertInt(string label, int actual, int expected)
    {
        if (actual != expected)
        {
            throw new Exception($"{label} mismatch! got={actual}, want={expected}");
        }
    }

    private static void VerifyWin64PInvokeLayouts()
    {
        // Mirror exact x64 struct sizes on 64-bit host (IntPtr.Size == 8)
        AssertInt("Host IntPtr.Size (64-bit)", IntPtr.Size, 8);

        AssertInt("INPUT x64 Marshal.SizeOf", Marshal.SizeOf(typeof(TestInput)), 40);
        AssertInt("BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO x64 Marshal.SizeOf", Marshal.SizeOf(typeof(TestBcryptAuthInfo)), 88);
        AssertInt("GUITHREADINFO x64 Marshal.SizeOf", Marshal.SizeOf(typeof(TestGuiThreadInfo)), 72);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TestInput { public uint type; public TestInputUnion U; }
    [StructLayout(LayoutKind.Explicit)]
    private struct TestInputUnion
    {
        [FieldOffset(0)] public TestMouseInput mi;
        [FieldOffset(0)] public TestKeybdInput ki;
        [FieldOffset(0)] public TestHardwareInput hi;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestMouseInput { public int dx, dy; public uint mouseData, dwFlags, time; public UIntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestKeybdInput { public ushort wVk, wScan; public uint dwFlags, time; public UIntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestHardwareInput { public uint uMsg; public ushort wParamL, wParamH; }

    [StructLayout(LayoutKind.Sequential)]
    private struct TestBcryptAuthInfo
    {
        public int cbSize, dwInfoVersion;
        public IntPtr pbNonce; public int cbNonce;
        public IntPtr pbAuthData; public int cbAuthData;
        public IntPtr pbTag; public int cbTag;
        public IntPtr pbMacContext; public int cbMacContext;
        public int cbAAD; public long cbData; public int dwFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TestRect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TestGuiThreadInfo
    {
        public int cbSize, flags;
        public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
        public TestRect rcCaret;
    }

    private static int Main()
    {
        // Canonical vector from docs/protocol.md
        byte[] masterKey = Hkdf.Base64UrlDecode("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
        AssertEqual("masterKey hex", Hkdf.ToHexLower(masterKey), "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");

        Hkdf.DeriveKeys(masterKey, out byte[] kAuth, out byte[] kEnc);
        AssertEqual("kAuth hex", Hkdf.ToHexLower(kAuth), "cf082e447637202e258c0721e39a9cfdaeae18da33ee52983785c52c42c8bda7");
        AssertEqual("kAuth b64u", Hkdf.Base64UrlEncode(kAuth), "zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac");
        AssertEqual("kEnc hex", Hkdf.ToHexLower(kEnc), "6331136ff81427fa0d46972ef4e9a0329f8c5d3cfb9ab0abb553bc1199074dac");
        AssertEqual("kEnc b64u", Hkdf.Base64UrlEncode(kEnc), "YzETb_gUJ_oNRpcu9OmgMp-MXTz7mrCrtVO8EZkHTaw");

        string body = "{\"msg_id\":\"vec-msg-001\",\"seq\":42,\"iv\":\"obLD1OX2BxgpOktc\",\"ciphertext\":\"jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw\"}";
        var signer = new RequestSigner(kAuth);
        string sig = signer.Sign(
            "POST",
            "/0123456789abcdef0123456789abcdef/api/v1/messages",
            "1735689600",
            "nonce-fixed-0001",
            Encoding.UTF8.GetBytes(body));
        AssertEqual("HMAC signature", sig, "0b8b3cd7bea2919fb4716252948e20ca4b31d7bd2dcf69c1076074f81cb08565");

        // Verify derived kEnc decrypts the exact AES-256-GCM vector (with AAD)
        byte[] iv = Hkdf.Base64UrlDecode("obLD1OX2BxgpOktc");
        byte[] ctWithTag = Hkdf.Base64UrlDecode("jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw");
        byte[] aad = Encoding.UTF8.GetBytes("vec-msg-001:42");
        int cipherLen = ctWithTag.Length - 16;
        byte[] cipher = new byte[cipherLen];
        byte[] tag = new byte[16];
        Buffer.BlockCopy(ctWithTag, 0, cipher, 0, cipherLen);
        Buffer.BlockCopy(ctWithTag, cipherLen, tag, 0, 16);
        byte[] plain = new byte[cipherLen];
        using (var aes = new AesGcm(kEnc, 16))
        {
            aes.Decrypt(iv, cipher, tag, plain, aad);
        }
        AssertEqual("AES-256-GCM plaintext", Encoding.UTF8.GetString(plain), "{\"type\":\"text\",\"text\":\"Hello 投字 🚀\",\"sent_at\":1735689600123}");

        VerifyWin64PInvokeLayouts();
        Console.WriteLine("PASS: C# HKDF-SHA256 + RequestSigner HMAC-SHA256 + AES-256-GCM vector + Win64 P/Invoke struct alignment (INPUT=40, BCRYPT_AUTH=88, GUITHREADINFO=72) verified.");
        return 0;
    }
}
